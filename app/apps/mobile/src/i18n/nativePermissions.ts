import { msg } from "gt-i18n";

export const nativePermissionMessages = {
  NSLocalNetworkUsageDescription: msg(
    "Allow Baskule to connect to Baskule servers on your local network or tailnet.",
  ),
  NSPhotoLibraryAddUsageDescription: msg("Allow Baskule to save images to your photo library."),
  NSMicrophoneUsageDescription: msg(
    "Allow Baskule to use your microphone for voice input and video recording.",
  ),
  NSCameraUsageDescription: msg(
    "Allow Baskule to use your camera to scan connection QR codes and capture photos and videos to attach.",
  ),
};
