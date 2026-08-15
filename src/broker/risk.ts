const CRITICAL_PATTERNS: Array<[RegExp, string]> = [
  [/\brm\s+[^\n]*(?:-rf|-fr)[^\n]*(?:\/\s|\/\*|--no-preserve-root)/i, "recursive deletion of system paths"],
  [/\b(?:mkfs|wipefs|fdisk|parted)\b/i, "block-device modification"],
  [/\bdd\b[^\n]*\bof=\/dev\//i, "raw block-device write"],
  [/\b(?:shutdown|poweroff|halt|reboot)\b/i, "host availability change"],
  [/\b(?:iptables|nft|ufw)\b/i, "firewall change"],
  [/\b(?:useradd|userdel|usermod|passwd|chpasswd)\b/i, "identity or credential change"],
  [/\b(?:k3s-uninstall|systemctl\s+(?:stop|disable)\s+(?:k3s|ssh|sshd|tailscaled))\b/i, "control-plane access change"],
];

export function classifyRisk(command: string): string {
  const matches = CRITICAL_PATTERNS.filter(([pattern]) => pattern.test(command)).map(([, description]) => description);
  if (matches.length > 0) return `critical: ${matches.join(", ")}`;
  if (/\b(?:rm|mv|chmod|chown|apt|dnf|yum|systemctl|docker|kubectl|tee|sed\s+-i)\b/i.test(command)) {
    return "high: mutates host state";
  }
  return "elevated: arbitrary root command";
}
