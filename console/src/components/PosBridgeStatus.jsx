import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, Send } from 'lucide-react';
import toast from 'react-hot-toast';
import { formatDateTime } from '../utils/formatDateTime';

// Apexora order bridge — how far a POS-linked seller's order has got on its
// way to (or out of) the seller's POS. Reads order.posBridge, a summary the
// API keeps on the order (marketplace-backend/services/posOrderBridge.js).

const BADGE_CLASS = {
  queued: 'badge-yellow',
  sent: 'badge-green',
  failed: 'badge-red',
  recorded_manually: 'badge-blue',
  not_sent: 'badge-blue',
  cancel_queued: 'badge-yellow',
  cancelled_in_pos: 'badge-blue',
  cancel_failed: 'badge-red',
};

export function PosBridgeBadge({ order }) {
  const { t } = useTranslation('common');
  const state = order?.posBridge?.enabled ? order.posBridge.state : null;
  if (!state || state === 'none') return null;
  return (
    <span className={`badge ${BADGE_CLASS[state] || 'badge-blue'}`} style={{ marginLeft: '6px' }}>
      {t(`posBridge.badge.${state}`)}
    </span>
  );
}

// Detail panel. `onRetry` is the API call for this console side (seller or
// admin); the Retry button shows only for a failed send. `jobs` (admin
// only) is the per-request history.
export function PosBridgePanel({ order, onRetry, onRetried, jobs }) {
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);
  const pb = order?.posBridge;
  if (!pb?.enabled || !pb.state || pb.state === 'none') return null;

  const failed = pb.state === 'failed' || pb.state === 'cancel_failed';
  const waiting = pb.state === 'queued' || pb.state === 'cancel_queued';

  const retry = async () => {
    setBusy(true);
    try {
      await onRetry(order._id);
      toast.success(t('posBridge.retried'));
      onRetried?.();
    } catch (err) {
      toast.error(err.response?.data?.message || t('error.generic'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="glass-card"
      style={{ padding: '16px 18px', borderRadius: '12px', marginBottom: '16px', border: `1px solid ${failed ? 'var(--accent-red)' : 'var(--border-light)'}` }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <Send size={14} />
          <strong style={{ fontSize: '13px' }}>{t('posBridge.title')}</strong>
          <span className={`badge ${BADGE_CLASS[pb.state] || 'badge-blue'}`}>{t(`posBridge.state.${pb.state}`)}</span>
        </div>
        {failed && onRetry && (
          <button className="btn-secondary" disabled={busy} onClick={retry}>
            <RefreshCw size={14} /> {t('posBridge.retry')}
          </button>
        )}
      </div>

      <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
        {pb.invoiceNumber && <span style={{ fontFamily: 'monospace' }}>{t('posBridge.invoice', { invoice: pb.invoiceNumber })}</span>}
        {(waiting || failed) && pb.attempts > 0 && (
          <span>
            {t('posBridge.attempt', { attempts: pb.attempts })}
            {waiting && pb.nextAttemptAt ? ` · ${t('posBridge.nextTry', { when: formatDateTime(pb.nextAttemptAt) })}` : ''}
          </span>
        )}
        {(waiting || failed) && pb.lastError && <span>{t('posBridge.lastError', { error: pb.lastError })}</span>}
        {pb.state === 'failed' && <span>{t('posBridge.failedHelp')}</span>}
        {pb.state === 'cancel_failed' && <span>{t('posBridge.cancelFailedHelp')}</span>}
      </div>

      {jobs?.length > 0 && (
        <div style={{ marginTop: '12px', overflowX: 'auto' }}>
          <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '6px' }}>{t('posBridge.history')}</div>
          <table className="data-table" style={{ fontSize: '12px' }}>
            <tbody>
              {jobs.map((j) => (
                <tr key={j._id}>
                  <td>{t(`posBridge.jobAction.${j.action}`)}</td>
                  <td>{t(`posBridge.jobStatus.${j.status}`)}</td>
                  <td>{t('posBridge.attempt', { attempts: j.attempts })}</td>
                  <td style={{ color: 'var(--text-muted)' }}>{j.closedReason || j.lastError || ''}</td>
                  <td style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{formatDateTime(j.sentAt || j.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
