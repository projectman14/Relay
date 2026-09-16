import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';

import { getDelivery, getDeliveryPayload, listAttempts } from '../api/deliveries';
import { AttemptsList } from '../components/AttemptsList';
import { PayloadView } from '../components/PayloadView';
import { ReplayButton } from '../components/ReplayButton';
import { StatusBadge } from '../components/StatusBadge';
import { ErrorState, LoadingState, errorMessage } from '../components/States';
import { formatDateTime } from '../lib/format';

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase text-slate-400">{label}</dt>
      <dd className="mt-0.5 text-sm text-slate-800">{value}</dd>
    </div>
  );
}

export function DeliveryDetailPage() {
  const { id } = useParams<{ id: string }>();
  const deliveryId = id ?? '';

  const detailQuery = useQuery({
    queryKey: ['delivery', deliveryId],
    queryFn: () => getDelivery(deliveryId),
    enabled: Boolean(deliveryId),
  });
  const attemptsQuery = useQuery({
    queryKey: ['delivery', deliveryId, 'attempts'],
    queryFn: () => listAttempts(deliveryId, { limit: 50 }),
    enabled: Boolean(deliveryId),
  });
  const payloadQuery = useQuery({
    queryKey: ['delivery', deliveryId, 'payload'],
    queryFn: () => getDeliveryPayload(deliveryId),
    enabled: Boolean(deliveryId),
  });

  if (detailQuery.isPending) return <LoadingState label="Loading delivery…" />;
  if (detailQuery.isError) {
    return (
      <ErrorState
        message={errorMessage(detailQuery.error)}
        onRetry={() => void detailQuery.refetch()}
      />
    );
  }

  const { delivery, event, destination } = detailQuery.data;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <h1 className="font-mono text-lg font-semibold text-slate-900">{delivery.id}</h1>
        <StatusBadge status={delivery.status} />
      </div>

      <section className="rounded-md border border-slate-200 bg-white p-4">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Field label="Event ID" value={<span className="font-mono text-xs">{event.id}</span>} />
          <Field label="Destination" value={`${destination.name} (${destination.url})`} />
          <Field label="Attempt count" value={delivery.attemptCount} />
          <Field label="Created" value={formatDateTime(delivery.createdAt)} />
          <Field label="Completed" value={formatDateTime(delivery.completedAt)} />
          <Field label="Next attempt" value={formatDateTime(delivery.nextAttemptAt)} />
          {delivery.leaseOwner ? (
            <Field
              label="Lease owner"
              value={<span className="font-mono text-xs">{delivery.leaseOwner}</span>}
            />
          ) : null}
          {delivery.leaseExpiresAt ? (
            <Field label="Lease expires" value={formatDateTime(delivery.leaseExpiresAt)} />
          ) : null}
          <Field
            label="Replay lineage"
            value={
              delivery.replayedFrom ? (
                <>
                  Replayed from{' '}
                  <Link to={`/deliveries/${delivery.replayedFrom}`} className="underline">
                    {delivery.replayedFrom}
                  </Link>
                </>
              ) : (
                'Original delivery'
              )
            }
          />
        </dl>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">Replay</h2>
        <ReplayButton deliveryId={delivery.id} status={delivery.status} />
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">Payload</h2>
        {payloadQuery.isPending ? <LoadingState label="Loading payload…" /> : null}
        {payloadQuery.isError ? (
          <ErrorState
            message={errorMessage(payloadQuery.error)}
            onRetry={() => void payloadQuery.refetch()}
          />
        ) : null}
        {payloadQuery.isSuccess ? (
          <PayloadView body={payloadQuery.data.body} contentType={payloadQuery.data.contentType} />
        ) : null}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-slate-700">Attempt history</h2>
        {attemptsQuery.isPending ? <LoadingState label="Loading attempts…" /> : null}
        {attemptsQuery.isError ? (
          <ErrorState
            message={errorMessage(attemptsQuery.error)}
            onRetry={() => void attemptsQuery.refetch()}
          />
        ) : null}
        {attemptsQuery.isSuccess ? <AttemptsList attempts={attemptsQuery.data.attempts} /> : null}
      </section>
    </div>
  );
}
