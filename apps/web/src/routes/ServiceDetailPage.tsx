import { useEffect, useState } from 'react'

import { IncidentTimeline } from '../components/IncidentTimeline'
import {
  ServiceUptimeChart,
  formatRegionalChecksLabel,
  formatState,
  formatUptime,
  formatWindowState,
} from '../components/ServiceGroupList'
import type { SnapshotLoadState, StatusSnapshot } from '../lib/api'
import { scheduleUtcDayChange } from '../lib/utc-day'

type ServiceDetailPageProps = {
  serviceId: string
  snapshot: StatusSnapshot
  loadState?: SnapshotLoadState
  onBack?: () => void
  onRetry?: () => void
}

export function ServiceDetailPage({
  serviceId,
  snapshot,
  loadState = 'ready',
  onBack,
  onRetry,
}: ServiceDetailPageProps) {
  const [todayUtc, setTodayUtc] = useState(() => new Date().toISOString().slice(0, 10))
  const [copiedKey, setCopiedKey] = useState<'markdown' | 'html' | null>(null)

  useEffect(() => scheduleUtcDayChange(setTodayUtc), [])

  useEffect(() => {
    if (!copiedKey) return
    const timerId = window.setTimeout(() => setCopiedKey(null), 2_000)
    return () => window.clearTimeout(timerId)
  }, [copiedKey])

  const service = snapshot.services.find((entry) => entry.id === serviceId)
  const backLink = (
    <a
      className="service-detail__back"
      href="/"
      onClick={
        onBack
          ? (event) => {
              event.preventDefault()
              onBack()
            }
          : undefined
      }
    >
      ← Back to all services
    </a>
  )

  if (!service) {
    return (
      <div className="page-stack">
        {backLink}
        <section className="panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Service detail</p>
              <h1>
                {loadState === 'loading' || loadState === 'idle'
                  ? 'Loading service…'
                  : 'Service not found'}
              </h1>
            </div>
            <p>
              {loadState === 'loading' || loadState === 'idle'
                ? 'Fetching live status data for this service.'
                : `No configured service matches "${serviceId}".`}
            </p>
          </div>
          {loadState === 'error' && onRetry ? (
            <button className="status-retry" onClick={onRetry} type="button">
              Retry
            </button>
          ) : null}
        </section>
      </div>
    )
  }

  const encodedId = encodeURIComponent(service.id)
  const origin = typeof window !== 'undefined' && window.location.origin ? window.location.origin : ''
  const badgePath = `/api/public/badge/${encodedId}.svg`
  const badgeUrl = `${origin}${badgePath}`
  const serviceUrl = `${origin}/services/${encodedId}`
  const markdownSnippet = `[![${service.name} status](${badgeUrl})](${serviceUrl})`
  const htmlSnippet = `<a href="${serviceUrl}"><img src="${badgeUrl}" alt="${service.name} status" /></a>`

  const copySnippet = async (key: 'markdown' | 'html', value: string) => {
    try {
      await navigator.clipboard?.writeText(value)
      setCopiedKey(key)
    } catch {
      setCopiedKey(null)
    }
  }

  const locations = service.locations ?? []
  const regionalChecksLabel = formatRegionalChecksLabel(service.historyDays?.at(-1), todayUtc)

  return (
    <div className="page-stack">
      {backLink}

      <section className="panel">
        <div className="service-row__top">
          <div className="service-row__identity">
            <p className="eyebrow">{service.group ?? 'Service'}</p>
            <h1>{service.name}</h1>
          </div>
          <div className="service-row__summary">
            <strong>{service.uptimePercentage === null ? '--' : formatUptime(service.uptimePercentage)}</strong>
            <span>{service.latencyMs === null ? '--' : `${service.latencyMs} ms median`}</span>
            <span className={`service-badge service-badge--${service.status}`}>
              {formatState(service.status)}
            </span>
          </div>
        </div>

        <ServiceUptimeChart service={service} />

        {locations.length > 0 ? (
          <div role="group" aria-label={`${service.name} ${regionalChecksLabel}`} className="service-locations">
            <span className="service-locations__label">{regionalChecksLabel}</span>
            {locations.map((location) => {
              const latestState = location.history.at(-1) ?? 'unknown'
              return (
                <span
                  className={`service-location service-location--${formatWindowState(latestState)}`}
                  key={`${service.id}-${location.label}`}
                >
                  <span>{location.label}</span>
                  <strong>{location.uptimePercentage === null ? '--' : formatUptime(location.uptimePercentage)}</strong>
                  <span>{location.latencyMs === null ? '--' : `${location.latencyMs} ms`}</span>
                </span>
              )
            })}
          </div>
        ) : null}

        <p className="service-row__notes">{service.notes}</p>
      </section>

      <section className="panel">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Embed</p>
            <h2>Status badge</h2>
          </div>
          <img alt={`${service.name} status badge`} src={badgePath} />
        </div>

        <div className="badge-snippets">
          <div className="badge-snippet">
            <div className="badge-snippet__header">
              <strong>Markdown</strong>
              <button
                className="badge-copy-button"
                onClick={() => void copySnippet('markdown', markdownSnippet)}
                type="button"
              >
                {copiedKey === 'markdown' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="badge-snippet__code"><code>{markdownSnippet}</code></pre>
          </div>

          <div className="badge-snippet">
            <div className="badge-snippet__header">
              <strong>HTML</strong>
              <button
                className="badge-copy-button"
                onClick={() => void copySnippet('html', htmlSnippet)}
                type="button"
              >
                {copiedKey === 'html' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="badge-snippet__code"><code>{htmlSnippet}</code></pre>
          </div>
        </div>
      </section>

      <IncidentTimeline
        incidents={snapshot.incidents}
        maintenance={snapshot.maintenance}
        services={snapshot.services.map(({ id, name }) => ({ id, name }))}
        selectedService={service.id}
        loadState={loadState}
        onRetry={onRetry}
        title={`${service.name} incident history`}
        eyebrow="Activity"
      />
    </div>
  )
}
