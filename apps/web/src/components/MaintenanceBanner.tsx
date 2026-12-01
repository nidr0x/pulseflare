import type { MaintenanceRecord, PublicServiceOption } from '../lib/api'
import { formatTimestamp } from '../lib/format'

type MaintenanceBannerProps = {
  maintenance: MaintenanceRecord[]
  services?: PublicServiceOption[]
}

export function MaintenanceBanner({ maintenance, services = [] }: MaintenanceBannerProps) {
  const entries = maintenance
    .filter((entry) => entry.status === 'scheduled' || entry.status === 'in_progress')
    .sort((left, right) => Date.parse(left.start) - Date.parse(right.start))

  if (entries.length === 0) {
    return null
  }

  return (
    <section className="panel maintenance-banner">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Maintenance</p>
          <h2>Current and upcoming maintenance</h2>
        </div>
        <p>Scheduled work stays visible on the status page without mixing it into the uptime rows.</p>
      </div>

      <div className="maintenance-banner__list">
        {(() => {
          const serviceNames = new Map(services.map((service) => [service.id, service.name]))

          return entries.map((entry) => (
            <article className="maintenance-banner__entry" key={entry.id}>
              <div className="maintenance-banner__header">
                <h3>{entry.title}</h3>
                <span className={`timeline-tag timeline-tag--${entry.status}`}>{entry.status}</span>
              </div>
              <p className="maintenance-banner__time">
                {entry.status === 'in_progress' ? 'In progress since ' : 'Starts '}
                {formatTimestamp(entry.start)}
              </p>
              <p>{entry.body}</p>
              <p className="maintenance-banner__services">
                <strong>Affected services:</strong>{' '}
                {entry.services.length === 0
                  ? 'All services'
                  : entry.services.map((serviceId) => serviceNames.get(serviceId) ?? serviceId).join(', ')}
              </p>
            </article>
          ))
        })()}
      </div>
    </section>
  )
}
