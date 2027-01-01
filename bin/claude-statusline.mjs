// `burnrings claude-statusline [on|off]`: what the app's "Keep it current"
// and "Undo" do, for people without the app.
import { join } from "node:path";
import { claudeLine, turnOff, turnOn } from "../collector/claude-line.mjs";
import { claudeConfigDir } from "../collector/claude-oauth-usage.mjs";
import { readDesktopPreferences, sourceConfiguration } from "../collector/desktop-preferences.mjs";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";

const ABOUT = `"burnrings claude-statusline on" adds one line to Claude Code's settings.
Claude Code then hands over its remaining limits while you use it in a
terminal. No sign-in is read, and "burnrings claude-statusline off" undoes it.`;

export async function runClaudeStatusline(wanted) {
  if (process.platform === "win32") {
    console.log("This works on macOS and Linux only.");
    return 1;
  }
  await loadPrivateEnvironment();
  // The Claude folder the ring is for can have been chosen in the app.
  const own = sourceConfiguration("claude", await readDesktopPreferences(), process.env).env;
  const line = await (wanted === "on" ? turnOn : wanted === "off" ? turnOff : claudeLine)(own);
  const kept = line.own ? " Your own status line stays as it is." : "";
  const said = {
    on: `On. The Claude ring updates when you use Claude Code in a terminal.${kept}` +
      (line.heard === false ? "\nNothing has arrived yet; it comes with Claude Code's next reply." : ""),
    off: "Off.",
  }[line.state];
  console.log(line.message ?? said);
  if (!wanted) console.log(`\n${ABOUT}${line.state === "off" && kept ? `\n${kept.trim()}` : ""}\n`);
  console.log(`Settings: ${join(claudeConfigDir(own), "settings.json")}`);
  return !wanted || (line.state === wanted && !line.message) ? 0 : 1;
}
