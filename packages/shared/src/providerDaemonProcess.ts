/** Only ESRCH is positive absence. EPERM or malformed PIDs preserve the owner. */
export function observeProviderDaemonProcess(pid: number): "present" | "exited" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return "unknown";
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    return error !== null && typeof error === "object" && "code" in error && error.code === "ESRCH"
      ? "exited"
      : "unknown";
  }
}
