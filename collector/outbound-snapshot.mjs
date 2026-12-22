import { homedir } from "node:os";
import { canPublish, publishedName } from "./account-cards.mjs";

// What a message can quote from this Mac: a path ("spawn /Users/…/claude
// ENOENT"), which usually starts with someone's login name, or the address a
// command line says it is signed in with. "/api/v1/key" and the like stay.
const LOCAL_PATH = /(?:file:\/\/|(?<![\w./~-]))(?:~|\/(?:Users|home|root|private|var|tmp|opt|usr|mnt|Volumes|Applications|Library|System))\/[^\s"'`,;:)]*|\b[A-Za-z]:\\[^\s"'`,;)]*/g;
const ADDRESS = /[^\s"'<>(=:/]+@[^\s"'<>)=:/]+\.[A-Za-z]{2,}/g;

// The home folder goes first, by its own name: with a space in it, nothing in
// the text would say where the path ends.
export function withoutLocalDetails(text, home = homedir()) {
  const own = new RegExp(`(?<![\\w.-])${home.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.-])`, "g");
  return (home.length > 1 ? text.replace(own, "~") : text)
    .replace(LOCAL_PATH, "[path]")
    .replace(ADDRESS, "[account]");
}

// What leaves this Mac when cloud sync is on. An allowlist: a new field stays
// here until it is added below, and the host name never goes out. The full
// text of a message is still on the card on this Mac.
export function outboundSnapshot(snapshot) {
  const outgoing = {
    generatedAt: snapshot.generatedAt,
    collector: {
      version: snapshot.collector.version,
      state: snapshot.collector.state,
      startedAt: snapshot.collector.startedAt,
    },
    providers: snapshot.providers
      .filter(canPublish)
      .map((provider) => ({
        id: provider.id,
        name: publishedName(provider),
        shortName: provider.shortName,
        accent: provider.accent,
        state: provider.state,
        plan: provider.plan,
        source: provider.source,
        sourceKind: provider.sourceKind,
        updatedAt: provider.updatedAt,
        billing: provider.billing,
        windows: provider.windows,
        balance: provider.balance,
        spend: provider.spend,
        usageDetails: provider.usageDetails,
        readings: provider.readings,
        message: provider.message,
        tokenUsage: provider.tokenUsage,
        tokenEstimates: provider.tokenEstimates,
      })),
  };
  // Every text, not only `message`: a hybrid card nests a second reading with
  // its own.
  return JSON.parse(JSON.stringify(outgoing, (_, value) =>
    typeof value === "string" ? withoutLocalDetails(value) : value));
}
