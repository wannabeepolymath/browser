import type { UpdateState } from "./updater";

export function updateMessage({ status, percent, checked, configured, waitingFor }: UpdateState) {
  switch (status) {
    case "current":
      return `Up to date · Checked ${new Date(checked).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    case "downloading":
      return `Downloading · ${percent}%`;
    case "waiting":
      if (!waitingFor) return "Preparing to restart…";
      return {
        agents: "Waiting for agents to finish",
        downloads: "Waiting for downloads to finish",
        both: "Waiting for agents and downloads to finish",
        service: "Waiting for the agent service",
        serviceAndDownloads: "Waiting for the agent service and downloads",
      }[waitingFor];
    case "needsToken":
      return configured
        ? "Check the token’s access to this repository"
        : "Add a GitHub token to check for updates";
    default:
      return {
        unavailable: "Unavailable in a development run",
        idle: "Updates download automatically",
        checking: "Checking for updates…",
        verifying: "Verifying update…",
        ready: "Ready to restart",
        later: "Update on next launch",
        unusable: "No usable update in the latest release",
        storage: "Couldn’t access the saved token",
        offline: "Couldn’t connect to GitHub",
        github: "GitHub couldn’t complete the request",
        rejected: "GitHub token rejected or expired",
        limited: "GitHub rate limit reached. Try again later.",
        tooLarge: "Download exceeds the expected size or the 512 MiB limit",
        interrupted: "Download interrupted",
        mismatch: "The download didn’t match the release",
        install:
          "Couldn’t prepare the update. Check free disk space and that Browzer is in Applications.",
      }[status];
  }
}
