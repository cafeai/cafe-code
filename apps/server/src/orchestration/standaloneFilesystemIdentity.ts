// Keep the server's existing module boundary for orchestration callers and
// their native test doubles. Desktop storage verifies the very same volume.
export {
  isStandaloneStableDevice,
  parseStandaloneVolumeUuid,
  readStandaloneDeviceIdentity,
} from "@cafecode/shared/standaloneFilesystemIdentity";
