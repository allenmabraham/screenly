#!/usr/bin/env bash
set -euo pipefail

unsigned_build="${MAC_UNSIGNED_BUILD:-false}"
script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
server_url="${SCREENLY_SERVER_URL:-}"

if [[ "${unsigned_build}" != "true" ]]; then
  required_variables=(
    APPLE_ID
    APPLE_APP_PASSWORD
    APPLE_TEAM_ID
    SCREENLY_SERVER_URL
  )

  for variable in "${required_variables[@]}"; do
    if [[ -z "${!variable:-}" ]]; then
      echo "Missing required environment variable: ${variable}" >&2
      exit 1
    fi
  done

  [[ "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] || { echo "Invalid Apple team ID" >&2; exit 1; }
  server_url="$(node "$script_directory/../../../.github/release.mjs" check-server)"
  # The leading '=' tells codesign to parse a literal requirement, not a file.
  developer_id="=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$APPLE_TEAM_ID\""
fi

command -v xcodegen >/dev/null || {
  echo "XcodeGen is required: brew install xcodegen" >&2
  exit 1
}

project_directory="$(cd "${script_directory}/.." && pwd)"
build_directory="${project_directory}/build/release"
archive_path="${build_directory}/Screenly.xcarchive"
staging_directory="${build_directory}/dmg"
output_path="${build_directory}/Screenly.dmg"
marketing_version="${MAC_APP_VERSION:-0.1.0}"
build_number="${MAC_BUILD_NUMBER:-1}"
expected_bundle_identifier="com.screenly.recorder"

rm -rf "${build_directory}"
mkdir -p "${staging_directory}"

cd "${project_directory}"
xcodegen generate

if [[ "${unsigned_build}" == "true" ]]; then
  signing=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO)
else
  signing=(DEVELOPMENT_TEAM="${APPLE_TEAM_ID}" CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="Developer ID Application")
fi

xcodebuild \
  -project Screenly.xcodeproj \
  -scheme Screenly \
  -configuration Release \
  -destination 'generic/platform=macOS' \
  -archivePath "${archive_path}" \
  archive \
  ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO \
  SCREENLY_SERVER_URL="${server_url}" \
  MARKETING_VERSION="${marketing_version}" \
  CURRENT_PROJECT_VERSION="${build_number}" \
  "${signing[@]}"

application_path="${archive_path}/Products/Applications/Screenly.app"
info_plist="${application_path}/Contents/Info.plist"
bundle_identifier="$(
  /usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "${info_plist}"
)"

if [[ "${bundle_identifier}" != "${expected_bundle_identifier}" ]]; then
  echo "Unexpected bundle identifier: ${bundle_identifier}" >&2
  echo "Expected: ${expected_bundle_identifier}" >&2
  exit 1
fi

if [[ "${unsigned_build}" == "true" ]]; then
  codesign \
    --force \
    --deep \
    --options runtime \
    --sign - \
    --identifier "${bundle_identifier}" \
    --requirements "=designated => identifier \"${bundle_identifier}\"" \
    --entitlements "${project_directory}/Screenly/Resources/Screenly.entitlements" \
    "${application_path}"
fi

codesign --verify --deep --strict --verbose=2 "${application_path}"
if [[ "$unsigned_build" != true ]]; then
  codesign --verify --strict -R "$developer_id" "$application_path"
fi

designated_requirement="$(
  codesign --display --requirements - "${application_path}" 2>&1 |
    awk '/^designated => / { print; exit }'
)"
if [[ "${designated_requirement}" != *"identifier \"${bundle_identifier}\""* ]]; then
  echo "Unexpected designated requirement: ${designated_requirement}" >&2
  exit 1
fi

ditto "${application_path}" "${staging_directory}/Screenly.app"
ln -s /Applications "${staging_directory}/Applications"

hdiutil create \
  -volname Screenly \
  -srcfolder "${staging_directory}" \
  -ov \
  -format UDZO \
  "${output_path}"

if [[ "${unsigned_build}" != "true" ]]; then
  codesign \
    --force \
    --timestamp \
    --sign "Developer ID Application" \
    "${output_path}"

  codesign --verify --strict -R "$developer_id" "$output_path"
  xcrun notarytool submit "${output_path}" \
    --apple-id "${APPLE_ID}" \
    --password "${APPLE_APP_PASSWORD}" \
    --team-id "${APPLE_TEAM_ID}" \
    --wait --output-format json > "$build_directory/notarization.json"
  if [[ "$(plutil -extract status raw "$build_directory/notarization.json")" != Accepted ]]; then
    echo "Notarization was not accepted." >&2
    exit 1
  fi

  xcrun stapler staple "${output_path}"
  xcrun stapler validate "${output_path}"
  codesign --verify --strict -R "$developer_id" "$output_path"
  spctl --assess --type open --context context:primary-signature "$output_path"
fi

# Check the actual disk image, including the app users will copy out of it.
hdiutil verify "$output_path"
mount_path="$build_directory/mounted"
mkdir "$mount_path"
hdiutil attach -readonly -nobrowse -mountpoint "$mount_path" "$output_path"
trap 'hdiutil detach "$mount_path"' EXIT
app="$mount_path/Screenly.app"
plist="$app/Contents/Info.plist"
[[ "$(plutil -extract CFBundleIdentifier raw "$plist")" == "$expected_bundle_identifier" ]]
[[ "$(plutil -extract CFBundleShortVersionString raw "$plist")" == "$marketing_version" ]]
[[ "$(plutil -extract CFBundleVersion raw "$plist")" == "$build_number" ]]
[[ "$(plutil -extract CFBundleExecutable raw "$plist")" == Screenly ]]
for arch in arm64 x86_64; do
  lipo "$app/Contents/MacOS/Screenly" -verify_arch "$arch"
done
codesign --verify --deep --strict "$app"
if [[ "$unsigned_build" != true ]]; then
  [[ "$(plutil -extract ScreenlyServerURL raw "$plist")" == "$server_url" ]]
  codesign --verify --strict -R "$developer_id" "$app"
  spctl --assess --type execute "$app"
fi
hdiutil detach "$mount_path"
trap - EXIT

shasum -a 256 "$output_path" | awk '{ print $1 }' > "$output_path.sha256"

echo "Release ready: ${output_path}"
