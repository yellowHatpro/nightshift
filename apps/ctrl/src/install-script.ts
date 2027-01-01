/** Makes the script for `curl -fsSL <address>/install | sh`. The host goes into a shell script, so only a plain host is correct. */
export function installScript(host: string): string | undefined {
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return undefined;
  const local = /^(127\.0\.0\.1|localhost)(:|$)/i.test(host);
  const origin = `${local ? "http" : "https"}://${host.toLowerCase()}`;
  // The shell runs main only after it has the full script.
  return `#!/bin/sh
# Installs the nightshift command and signs in to ${origin}
set -eu
main() {
  url="${origin}"
  if ! command -v npm >/dev/null || ! node -e 'process.exit(parseInt(process.versions.node) < 22 ? 1 : 0)'; then
    echo "Nightshift needs Node.js 22 or newer. Get it from https://nodejs.org, then run this command again." >&2
    exit 1
  fi
  prefix="$(npm prefix -g)"
  # Without permission for the npm folder, use the home folder. This needs no sudo.
  if [ ! -w "$prefix/lib/node_modules" ]; then prefix="$HOME/.local"; fi
  echo "Installing Nightshift..."
  npm install -g --silent --no-audit --no-fund --prefix "$prefix" "$url/nightshift.tgz" </dev/null
  case ":$PATH:" in
    *":$prefix/bin:"*) ;;
    *) command -v nightshift >/dev/null || echo "Add this line to your shell profile: export PATH=\\"$prefix/bin:\\$PATH\\"" ;;
  esac
  if grep -qsF "\\"url\\":\\"$url\\"" "$HOME/.config/nightshift/config.json"; then
    echo "Nightshift is up to date. Open your project folder, then run: nightshift runner"
  else
    # The script comes from stdin, so read the password from the terminal.
    "$prefix/bin/nightshift" login "$url" </dev/tty
  fi
}
main
`;
}
