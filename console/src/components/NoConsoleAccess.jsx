import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ShieldOff } from 'lucide-react';
import { useAuth } from '../context/useAuth';

// Shown instead of the console when a signed-in account has no platform
// role and no store (e.g. a storefront customer). Access is still refused
// by the API on every request — this only replaces the empty screen they
// used to get with an explanation and a way out.
const STOREFRONT_URL = import.meta.env.VITE_STOREFRONT_URL || 'http://localhost:5174';

export default function NoConsoleAccess() {
  const { t } = useTranslation('auth');
  const { logout } = useAuth();
  const navigate = useNavigate();

  const signOut = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}>
      <div className="glass-card animate-fade" role="alert" style={{ padding: '32px', width: '100%', maxWidth: '420px', textAlign: 'center' }}>
        <ShieldOff size={28} color="var(--accent-primary)" style={{ marginBottom: '12px' }} />
        <h1 className="page-title" style={{ fontSize: '20px', marginBottom: '10px' }}>{t('noAccess.heading')}</h1>
        <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '20px' }}>{t('noAccess.body')}</p>
        <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn-primary" onClick={signOut}>{t('noAccess.logout')}</button>
          <a className="btn-secondary" href={STOREFRONT_URL}>{t('noAccess.storefront')}</a>
        </div>
      </div>
    </div>
  );
}
