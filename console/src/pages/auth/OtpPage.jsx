import { useEffect, useState } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { useAuth } from '../../context/useAuth';
import { resendOtp } from '../../api/services';

// Matches the API's resend cooldown (OTP_RESEND_COOLDOWN_SECONDS, 60 by
// default). The API is still the judge: a refused resend shows its message.
const RESEND_AFTER_SECONDS = 60;

export default function OtpPage() {
  const { t } = useTranslation('auth');
  const navigate = useNavigate();
  const location = useLocation();
  const { verifyOtp } = useAuth();

  const userId = location.state?.userId;
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [resendAt, setResendAt] = useState(() => Date.now() + RESEND_AFTER_SECONDS * 1000);
  const [now, setNow] = useState(() => Date.now());
  const [resending, setResending] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const secondsLeft = Math.max(0, Math.ceil((resendAt - now) / 1000));

  if (!userId) {
    // Arrived here directly (refresh, bookmark) without a login step first.
    navigate('/login', { replace: true });
    return null;
  }

  const handleResend = async () => {
    if (resending) return;
    setResending(true);
    try {
      await resendOtp(userId);
      toast.success(t('otp.resent'));
      setCode('');
      setResendAt(Date.now() + RESEND_AFTER_SECONDS * 1000);
    } catch (err) {
      toast.error(err.response?.data?.message || t('otp.resendFailed'));
      const wait = Number((err.response?.data?.message || '').match(/(\d+) seconds?/)?.[1]);
      if (wait) setResendAt(Date.now() + wait * 1000);
    } finally {
      setResending(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await verifyOtp(userId, code);
      navigate('/', { replace: true });
    } catch (err) {
      toast.error(err.response?.data?.message || t('otp.invalidCode'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}>
      <form onSubmit={handleSubmit} className="glass-card animate-fade" style={{ padding: '32px', width: '100%', maxWidth: '380px' }}>
        <h1 className="page-title" style={{ marginBottom: '8px', fontSize: '22px' }}>{t('otp.heading')}</h1>
        <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '20px' }}>{t('otp.subtitle')}</p>

        <label style={{ display: 'block', marginBottom: '20px' }}>
          <span style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>{t('otp.codeLabel')}</span>
          <input
            type="text"
            inputMode="numeric"
            pattern="\d{6}"
            maxLength={6}
            className="input-field"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            style={{ letterSpacing: '4px', fontSize: '18px', textAlign: 'center' }}
            autoFocus
            required
          />
        </label>

        <button type="submit" className="btn-primary" disabled={submitting || code.length !== 6} style={{ width: '100%', justifyContent: 'center', marginBottom: '12px' }}>
          {t('otp.submit')}
        </button>

        <button type="button" className="btn-secondary" onClick={handleResend} disabled={resending || secondsLeft > 0} style={{ width: '100%', justifyContent: 'center', marginBottom: '12px' }}>
          {secondsLeft > 0 ? t('otp.resendIn', { seconds: secondsLeft }) : t('otp.resend')}
        </button>

        <Link to="/login" style={{ display: 'block', textAlign: 'center', fontSize: '13px', color: 'var(--text-muted)' }}>
          {t('otp.backToLogin')}
        </Link>
      </form>
    </div>
  );
}
