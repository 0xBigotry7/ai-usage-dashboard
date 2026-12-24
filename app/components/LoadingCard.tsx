/**
 * Placeholder card, shown until the first snapshot says what is connected. It
 * names no source: which ones there are is exactly what is not known yet.
 */
export function LoadingCard() {
  return (
    <article
      className="provider-card provider-card--loading"
      aria-busy="true"
      aria-label="Reading usage"
    >
      <header className="provider-card__header">
        <div className="provider-identity">
          <span className="provider-logo provider-logo--placeholder" />
          <div className="loading-lines loading-lines--title">
            <span />
            <span />
          </div>
        </div>
      </header>
      <div className="loading-lines">
        <span />
        <span />
        <span />
      </div>
    </article>
  );
}
