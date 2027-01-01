import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { getServerEnv } from "./env";

const UPLOAD_URL_TTL_SECONDS = 15 * 60;
const DOWNLOAD_URL_TTL_SECONDS = 15 * 60;

let client: S3Client | undefined;
let uploadClient: S3Client | undefined;

function getStorageClient(forUpload = false) {
  const env = getServerEnv();
  const separateEndpoint =
    forUpload && env.STORAGE_BACKEND === "s3" && env.STORAGE_UPLOAD_ENDPOINT;
  const existing = separateEndpoint ? uploadClient : client;
  if (existing) return existing;
  const storage = new S3Client({
    region: env.STORAGE_BACKEND === "gcs" ? "auto" : env.STORAGE_REGION,
    endpoint:
      env.STORAGE_BACKEND === "gcs"
        ? "https://storage.googleapis.com"
        : separateEndpoint || env.STORAGE_ENDPOINT,
    forcePathStyle:
      env.STORAGE_BACKEND === "gcs" ? false : env.STORAGE_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: env.STORAGE_ACCESS_KEY_ID,
      secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY,
    },
  });
  if (separateEndpoint) uploadClient = storage;
  else client = storage;
  return storage;
}

export async function createMultipartUpload(input: {
  key: string;
  contentType: string;
  title: string;
}) {
  const env = getServerEnv();
  const result = await getStorageClient().send(
    new CreateMultipartUploadCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: input.key,
      ContentType: input.contentType,
      CacheControl: "private, no-store",
      Metadata: {
        title: input.title,
      },
    }),
  );

  if (!result.UploadId) {
    throw new Error(
      "The storage provider did not return a multipart upload ID.",
    );
  }

  return result.UploadId;
}

export async function signUploadParts(input: {
  key: string;
  uploadId: string;
  partNumbers: number[];
}) {
  const env = getServerEnv();

  return Promise.all(
    input.partNumbers.map(async (partNumber) => ({
      partNumber,
      url: await getSignedUrl(
        getStorageClient(true),
        new UploadPartCommand({
          Bucket: env.STORAGE_BUCKET,
          Key: input.key,
          UploadId: input.uploadId,
          PartNumber: partNumber,
        }),
        { expiresIn: UPLOAD_URL_TTL_SECONDS },
      ),
    })),
  );
}

export async function completeMultipartUpload(input: {
  key: string;
  uploadId: string;
  parts: CompletedPart[];
}) {
  const env = getServerEnv();

  await getStorageClient().send(
    new CompleteMultipartUploadCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: input.key,
      UploadId: input.uploadId,
      MultipartUpload: {
        Parts: input.parts,
      },
    }),
  );
}

export async function objectSize(key: string) {
  const env = getServerEnv();

  try {
    const object = await getStorageClient().send(
      new HeadObjectCommand({
        Bucket: env.STORAGE_BUCKET,
        Key: key,
      }),
    );
    return object.ContentLength ?? null;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "NotFound" || error.name === "NoSuchKey")
    ) {
      return null;
    }

    throw error;
  }
}

export async function getObjectMetadata(key: string) {
  const env = getServerEnv();
  const result = await getStorageClient().send(
    new HeadObjectCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: key,
    }),
  );

  return result.Metadata ?? {};
}

export async function abortMultipartUpload(input: {
  key: string;
  uploadId: string;
}) {
  const env = getServerEnv();

  await getStorageClient().send(
    new AbortMultipartUploadCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: input.key,
      UploadId: input.uploadId,
    }),
  );
}

// Never hand out a bearer URL that can keep serving a revoked recording.
// Stream without buffering the file, including range requests from the player.
export async function streamMedia(
  request: Request,
  key: string,
  contentType: string,
) {
  const range = request.headers.get("range");
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
    return new Response(null, { status: 416 });
  }
  const input = {
    Bucket: getServerEnv().STORAGE_BUCKET,
    Key: key,
    Range: range ?? undefined,
  };
  const options = { abortSignal: request.signal };
  try {
    const client = getStorageClient();
    const result =
      request.method === "HEAD"
        ? await client.send(new HeadObjectCommand(input), options)
        : await client.send(new GetObjectCommand(input), options);
    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
    });
    if (result.ContentLength !== undefined) {
      headers.set("Content-Length", String(result.ContentLength));
    }
    if (result.ContentRange) headers.set("Content-Range", result.ContentRange);
    const body = "Body" in result ? result.Body?.transformToWebStream() : null;
    return new Response(body, {
      status: result.ContentRange ? 206 : 200,
      headers,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "InvalidRange") {
      return new Response(null, { status: 416 });
    }
    if (
      error instanceof Error &&
      ["NoSuchKey", "NotFound"].includes(error.name)
    ) {
      return new Response(null, { status: 404 });
    }
    throw error;
  }
}

export async function getDownloadUrl(key: string, fileName: string) {
  const env = getServerEnv();
  const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, "-");

  return getSignedUrl(
    getStorageClient(),
    new GetObjectCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${safeFileName}"`,
    }),
    { expiresIn: DOWNLOAD_URL_TTL_SECONDS },
  );
}

export async function deleteObjects(keys: Array<string | null>) {
  const objectKeys = [
    ...new Set(keys.filter((key): key is string => Boolean(key))),
  ];

  if (objectKeys.length === 0) {
    return;
  }

  const env = getServerEnv();
  const result = await getStorageClient().send(
    new DeleteObjectsCommand({
      Bucket: env.STORAGE_BUCKET,
      Delete: {
        Objects: objectKeys.map((Key) => ({ Key })),
        Quiet: true,
      },
    }),
  );

  if (result.Errors?.length) {
    throw new Error(
      `Object deletion failed for: ${result.Errors.map((error) => error.Key).join(", ")}`,
    );
  }
}

export async function deleteObjectPrefix(prefix: string) {
  const env = getServerEnv();
  let continuationToken: string | undefined;

  do {
    const result = await getStorageClient().send(
      new ListObjectsV2Command({
        Bucket: env.STORAGE_BUCKET,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    await deleteObjects(
      result.Contents?.map((object) => object.Key ?? null) ?? [],
    );
    continuationToken = result.NextContinuationToken;
  } while (continuationToken);
}

/**
 * Cheapest authenticated round-trip to the bucket. Listing is already a
 * required permission (see `deleteObjectPrefix`), so a readiness probe never
 * demands more access than the application itself.
 */
export async function checkStorageConnectivity(abortSignal?: AbortSignal) {
  const env = getServerEnv();

  await getStorageClient().send(
    new ListObjectsV2Command({
      Bucket: env.STORAGE_BUCKET,
      MaxKeys: 1,
    }),
    { abortSignal },
  );
}
