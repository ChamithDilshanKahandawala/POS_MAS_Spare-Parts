import { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import { ChevronRight, AlertTriangle, Package } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getListings, getCategoryTree } from '../api/marketplaceServices';
import { normalizeListing, listingFitsVehicle, localizedPick } from '../api/marketplaceAdapters';
import { useCart } from '../context/useCart';
import useSelectedVehicle from '../hooks/useSelectedVehicle';
import ProductGrid from '../components/product/ProductGrid';
import ListingFilters from '../components/product/ListingFilters';
import { rupeesToCents } from '../utils/rupeesToCents';
import VehicleFilterBar from '../components/VehicleFilterBar';
import VehiclePicker from '../components/VehiclePicker';
import { PLATFORM_INFO } from '../config/store';

const DEFAULT_TITLE = `${PLATFORM_INFO.name} | Vehicle Parts Marketplace in Sri Lanka`;

function SkeletonBar({ height, width }) {
  return (
    <div style={{
      height, width: width || '100%', borderRadius: '10px', background: 'var(--bg-card)',
      backgroundImage: 'linear-gradient(90deg, var(--bg-card) 25%, var(--bg-secondary) 50%, var(--bg-card) 75%)',
      backgroundSize: '200% 100%', animation: 'shimmer 1.5s infinite',
    }} />
  );
}

function flattenCategories(nodes, out = []) {
  for (const node of nodes) {
    out.push(node);
    flattenCategories(node.children || [], out);
  }
  return out;
}

// Milestone 5 Part D.2/D.4 — server-side filters/facets/pagination
// (replacing CategoryPagePos.jsx's client-side filtering) plus the
// vehicle filter bar.
export default function CategoryPageMarketplace() {
  const { t, i18n } = useTranslation(['category', 'common', 'marketplace']);
  const { slug } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { addToCart } = useCart();
  const { vehicle, select: selectVehicle, clear: clearVehicle } = useSelectedVehicle();

  const [allCategories, setAllCategories] = useState([]);
  const [result, setResult] = useState(null);
  const [loadStatus, setLoadStatus] = useState('loading');
  const [vehiclePickerOpen, setVehiclePickerOpen] = useState(false);

  const sort = searchParams.get('sort') || 'newest';
  const brand = searchParams.get('brand') || '';
  const condition = searchParams.get('condition') || '';
  const priceMin = searchParams.get('priceMin') || '';
  const priceMax = searchParams.get('priceMax') || '';
  const page = Number(searchParams.get('page') || 1);

  useEffect(() => {
    getCategoryTree().then(({ data }) => setAllCategories(flattenCategories(data.tree || []))).catch(() => {});
  }, []);

  // A pure derivation of allCategories+slug, not its own state — avoids
  // needing a second effect that would just be setState-syncing one piece
  // of state from another.
  const category = useMemo(() => allCategories.find((c) => c.slug === slug) || null, [allCategories, slug]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (allCategories.length > 0) setLoadStatus(category ? 'loading' : 'notfound');
  }, [allCategories, category]);

  const load = useCallback(() => {
    if (!category) return;
    setLoadStatus('loading');
    const params = {
      category: category.id, sort, page, limit: 24,
      brand: brand || undefined,
      condition: condition || undefined,
      priceMin: rupeesToCents(priceMin),
      priceMax: rupeesToCents(priceMax),
    };
    if (vehicle) {
      params.make = vehicle.makeId;
      params.model = vehicle.modelName;
      if (vehicle.year) params.year = vehicle.year;
    }
    getListings(params)
      .then(({ data }) => { setResult(data); setLoadStatus('ready'); })
      .catch(() => setLoadStatus('error'));
  }, [category, sort, brand, condition, priceMin, priceMax, page, vehicle]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);
  useEffect(() => { window.scrollTo(0, 0); }, [slug]);

  useEffect(() => {
    if (!category) return;
    document.title = `${localizedPick(category.name, i18n.language)} | ${PLATFORM_INFO.name}`;
    return () => { document.title = DEFAULT_TITLE; };
  }, [category, i18n.language]);

  const updateParams = (patch) => {
    const next = new URLSearchParams(searchParams);
    Object.entries(patch).forEach(([key, value]) => {
      if (value == null || value === '') next.delete(key);
      else next.set(key, String(value));
    });
    if (!('page' in patch)) next.delete('page');
    setSearchParams(next, { replace: true });
  };

  const products = useMemo(() => (result?.listings || []).map((l) => normalizeListing(l, { lang: i18n.language, categoryName: category ? localizedPick(category.name, i18n.language) : '' })), [result, i18n.language, category]);
  const clearAll = () => setSearchParams(new URLSearchParams(), { replace: true });

  if (loadStatus === 'notfound') {
    return (
      <div className="animate-fade" style={{ textAlign: 'center', padding: '80px 24px' }}>
        <Package size={36} style={{ opacity: 0.35, color: 'var(--text-muted)' }} />
        <p style={{ fontWeight: 700, fontSize: '18px', color: 'var(--text-primary)', marginTop: '16px' }}>{t('notFound.title')}</p>
        <p style={{ fontSize: '14px', color: 'var(--text-muted)', marginBottom: '20px' }}>{t('notFound.subtitle')}</p>
        <button className="btn-primary" onClick={() => navigate('/')}>{t('common:nav.backToStore')}</button>
      </div>
    );
  }

  if (loadStatus === 'error') {
    return (
      <div className="animate-fade" style={{ textAlign: 'center', padding: '80px 24px' }}>
        <AlertTriangle size={36} style={{ opacity: 0.35, color: 'var(--accent-red)' }} />
        <p style={{ fontWeight: 700, fontSize: '18px', color: 'var(--text-primary)', marginTop: '16px' }}>{t('error.title')}</p>
        <button className="btn-primary" onClick={load}>{t('actions.tryAgain')}</button>
      </div>
    );
  }

  return (
    <div className="animate-fade">
      <nav style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', color: 'var(--text-muted)', marginBottom: '16px' }}>
        <Link to="/" style={{ color: 'var(--text-muted)', textDecoration: 'none' }}>{t('breadcrumb.home')}</Link>
        <ChevronRight size={12} />
        <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>{category ? localizedPick(category.name, i18n.language) : ''}</span>
      </nav>

      {loadStatus === 'loading' && !result ? (
        <SkeletonBar height={32} width="240px" />
      ) : (
        <>
          <h1 className="page-title" style={{ marginBottom: '4px' }}>{category ? localizedPick(category.name, i18n.language) : ''}</h1>
          <p style={{ color: 'var(--text-muted)', fontSize: '13px', marginBottom: '20px' }}>{t('productCount', { count: result?.total ?? 0 })}</p>
        </>
      )}

      {vehiclePickerOpen ? (
        <div className="glass-card" style={{ padding: '18px', borderRadius: '14px', marginBottom: '16px' }}>
          <VehiclePicker initial={vehicle} onSelect={(v) => { selectVehicle(v); setVehiclePickerOpen(false); }} />
        </div>
      ) : (
        <VehicleFilterBar vehicle={vehicle} onChange={() => setVehiclePickerOpen(true)} onClear={clearVehicle} />
      )}

      <ListingFilters
        result={result}
        filters={{ sort, brand, condition, priceMin, priceMax }}
        onChange={updateParams}
        onClearAll={clearAll}
        sortId="category-sort"
      />

      {loadStatus === 'loading' ? (
        <ProductGrid products={[]} loading onAddToCart={addToCart} />
      ) : products.length === 0 ? (
        <div className="glass-card" style={{ textAlign: 'center', padding: '60px', color: 'var(--text-muted)' }}>
          <Package size={48} style={{ opacity: 0.15, margin: '0 auto 16px', display: 'block' }} />
          <p style={{ fontWeight: 600, fontSize: '15px' }}>{t('empty.title')}</p>
          <button className="btn-primary" style={{ marginTop: '12px' }} onClick={clearAll}>{t('empty.cta')}</button>
        </div>
      ) : (
        <>
          <ProductGrid
            products={products}
            loading={false}
            onCardClick={(p) => navigate(`/product/${p._id}`)}
            onAddToCart={addToCart}
            getFitmentBadge={(p) => (vehicle ? (listingFitsVehicle(p.__fitment, vehicle) ? 'fits' : (p.__fitment?.length ? 'check' : undefined)) : undefined)}
          />
          {result && page < result.pages && (
            <div style={{ textAlign: 'center', marginTop: '8px', paddingBottom: '40px' }}>
              <button className="btn-secondary" onClick={() => updateParams({ page: page + 1 })}>
                {t('loadMore', { count: result.total - products.length })}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
