import { memo, type CSSProperties } from "react";
import {
  formatAge,
  formatBalance,
  formatRunway,
  formatSpend,
  formatUpdated,
} from "../../lib/format";
import { providerHealth, providerStateLabel } from "../../lib/provider-selectors";
import type { Provider } from "../../lib/usage-types";
import { ProviderLogo, brandAccent } from "../provider-logo";

/**
 * Pay-as-you-go sources. A prepaid balance has no total and no reset, so
 * there is no whole to draw a ring from: each source gets its figures (what
 * is left, what went, how long it lasts) on one line instead of a card.
 */
export const BalanceStrip = memo(function BalanceStrip({
  providers,
  now,
}: {
  /** Visible providers marked `billing: "prepaid"`. */
  providers: Provider[];
  /** Ticking clock from useUsageData; ages and staleness follow it. */
  now: number;
}) {
  if (!providers.length) return null;

  return (
    <section className="balance-strip" aria-labelledby="balance-strip-title">
      <header className="balance-strip__heading">
        <h2 id="balance-strip-title">Pay-as-you-go</h2>
        <small>Prepaid balances · spend estimated from balance readings</small>
      </header>
      <ul className="balance-strip__list">
        {providers.map((provider) => (
          <BalanceItem key={provider.id} provider={provider} now={now} />
        ))}
      </ul>
    </section>
  );
});

function BalanceItem({ provider, now }: { provider: Provider; now: number }) {
  const isReady = provider.state === "ready";
  // Only a ready source can be stale; a failed one says why it failed.
  const stale = providerHealth(provider, now) === "stale";
  const { balance, spend } = provider;
  const runway = formatRunway(spend?.runwayDays);

  return (
    <li
      className={`balance-item ${stale ? "balance-item--stale" : ""}`}
      data-provider={provider.id}
      // A ready source keeps its note within reach without a second line.
      title={isReady ? provider.message || undefined : undefined}
      style={{ "--provider-accent": brandAccent(provider) } as CSSProperties}
    >
      <div className="balance-item__identity">
        <ProviderLogo provider={provider} />
        <div>
          <h3>{provider.name}</h3>
          <p>{provider.plan || provider.source}</p>
        </div>
      </div>

      {isReady ? (
        <>
          <div className="balance-item__balance">
            <strong>
              {balance
                ? `${balance.approximate ? "≈" : ""}${formatBalance(balance.value, balance.unit, 2)}`
                : "—"}
            </strong>
            <span>{balance ? balance.label : "Balance not reported"}</span>
          </div>
          <div className="balance-item__pace">
            {balance ? (
              <>
                <p className={spend ? undefined : "balance-item__pending"}>
                  {formatSpend(spend)}
                </p>
                {runway ? <p>{runway}</p> : null}
              </>
            ) : (
              // Without a balance there is nothing to track; say why instead.
              <p className="balance-item__pending">{provider.message}</p>
            )}
          </div>
        </>
      ) : (
        <p className="balance-item__problem">{provider.message}</p>
      )}

      <div className="balance-item__meta">
        <span
          className={`state-pill state-pill--${provider.state} ${stale ? "state-pill--stale" : ""}`}
        >
          <i />
          {stale
            ? `Stale · ${formatAge(provider.updatedAt, now)}`
            : providerStateLabel(provider, now)}
        </span>
        {isReady && !stale ? (
          <small title={formatUpdated(provider.updatedAt)}>
            {formatAge(provider.updatedAt, now)}
          </small>
        ) : null}
      </div>
    </li>
  );
}
