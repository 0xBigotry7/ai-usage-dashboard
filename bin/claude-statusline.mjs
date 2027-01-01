// `burnrings claude-statusline [on|off]`: what the app's "Keep it current"
// and "Undo" do, for people without the app.
import { join } from "node:path";
import { claudeCards, claudeLine, NOT_USED, turnOff, turnOn } from "../collector/claude-line.mjs";
import { claudeConfigDir } from "../collector/claude-oauth-usage.mjs";
import { readDesktopPreferences } from "../collector/desktop-preferences.mjs";
import { loadPrivateEnvironment } from "../collector/private-env.mjs";

const ABOUT = `"burnrings claude-statusline on" adds one line to Claude Code's settings.
Claude Code then hands over its remaining limits while you use it in a
terminal. No sign-in is read, and "burnrings claude-statusline off" undoes it.`;
const OWN = `Your own status line shows the same as before. Its entry in the settings is
extended, and "off" restores it.`;
const HINTS = `In Claude Code, some hints below the prompt no longer appear, such as
"? for shortcuts".`;

export async function runClaudeStatusline(wanted) {
  if (process.platform === "win32") {
    console.log("This works on macOS and Linux only.");
    return 1;
  }
  await loadPrivateEnvironment();
  // The Claude folder the ring is for can have been chosen in the app.
  const { env: own, used } = claudeCards(await readDesktopPreferences(), process.env).get("claude");
  const line = await (wanted === "on" ? turnOn : wanted === "off" ? turnOff : claudeLine)(own);
  const said = {
    on: !used ? NOT_USED : "On. The Claude ring updates when you use Claude Code in a terminal." +
      (line.heard === false ? "\nNothing has arrived yet; it comes with Claude Code's next reply." : ""),
    off: "Off.",
  }[line.state];
  console.log(line.message ?? line.idle ?? said);
  if (!wanted) console.log(`\n${ABOUT}\n${line.own ? OWN : HINTS}\n`);
  console.log(`Settings: ${join(claudeConfigDir(own), "settings.json")}`);
  return !wanted || (line.state === wanted && !line.message) ? 0 : 1;
}
