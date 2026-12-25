import { useState } from 'react';
// eslint-disable-next-line no-unused-vars
import { motion, AnimatePresence } from 'motion/react';
import { SlidersHorizontal, X, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import useIsMobile from '../../hooks/useIsMobile';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';
import { formatLKR } from '../../utils/formatLKR';

// Sort + condition/brand/price facets for a public listings result — the
// toolbar on desktop, a bottom sheet on mobile, and "Clear all". Shared by
// the category page and the search results page; every change goes through
// onChange(patch) so the page keeps the filters in the URL.
function activeListingFilterCount({ sort, brand, condition, priceMin, priceMax }) {
  return (brand ? 1 : 0) + (condition ? 1 : 0) + (priceMin || priceMax ? 1 : 0) + (sort && sort !== 'newest' ? 1 : 0);
}

export default function ListingFilters({ result, filters, onChange, onClearAll, sortId = 'listing-sort' }) {
  const { t } = useTranslation(['category', 'common', 'marketplace']);
  const isMobile = useIsMobile(1024);
  const reducedMotion = usePrefersReducedMotion();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { brand, condition, priceMin, priceMax } = filters;
  const sort = filters.sort || 'newest';
  const activeFilterCount = activeListingFilterCount(filters);

  const toolbarContent = (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <label htmlFor={sortId} style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)' }}>{t('toolbar.sort')}</label>
        <select id={sortId} className="select-field" value={sort} onChange={(e) => onChange({ sort: e.target.value === 'newest' ? null : e.target.value })} style={{ width: 'auto', borderRadius: '10px', fontSize: '13px' }}>
          <option value="newest">{t('toolbar.sortOptions.featured')}</option>
          <option value="price_asc">{t('toolbar.sortOptions.price_asc')}</option>
          <option value="price_desc">{t('toolbar.sortOptions.price_desc')}</option>
        </select>
      </div>

      {result?.facets?.conditions?.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)' }}>{t('marketplace:category.condition')}:</span>
          {result.facets.conditions.map((c) => (
            <button
              key={c.value} type="button" onClick={() => onChange({ condition: condition === c.value ? null : c.value })}
              aria-pressed={condition === c.value}
              style={chipStyle(condition === c.value)}
            >
              {t(`marketplace:category.conditions.${c.value}`)} ({c.count})
            </button>
          ))}
        </div>
      )}

      {result?.facets?.brands?.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)' }}>{t('toolbar.brand')}:</span>
          {result.facets.brands.slice(0, 10).map((b) => (
            <button key={b.value} type="button" onClick={() => onChange({ brand: brand === b.value ? null : b.value })} aria-pressed={brand === b.value} style={chipStyle(brand === b.value)}>
              {b.value} ({b.count})
            </button>
          ))}
        </div>
      )}

      {result?.facets?.priceRanges?.some((r) => r.count > 0) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)' }}>{t('marketplace:category.price')}:</span>
          {result.facets.priceRanges.filter((r) => r.count > 0).map((r) => {
            const active = priceMin === String(r.min / 100) && (priceMax === String((r.max ?? 0) / 100) || (!r.max && priceMax === ''));
            return (
              <button
                key={`${r.min}-${r.max}`} type="button" aria-pressed={active}
                onClick={() => onChange(active ? { priceMin: null, priceMax: null } : { priceMin: r.min / 100, priceMax: r.max ? r.max / 100 : null })}
                style={chipStyle(active)}
              >
                {/* facets.priceRanges arrives in cents (same unit as priceCents
                    everywhere else in the public API) — formatLKR expects plain
                    rupees, so these must be divided by 100 before formatting,
                    the same conversion already applied to the click handler's
                    priceMin/priceMax above. Missing it here showed "Rs.
                    100,000.00" for a Rs. 1,000 bucket. */}
                {r.max ? `${formatLKR(r.min / 100)} – ${formatLKR(r.max / 100)}` : `${formatLKR(r.min / 100)}+`} ({r.count})
              </button>
            );
          })}
        </div>
      )}
    </>
  );

  return (
    <>
      {isMobile ? (
        <button type="button" onClick={() => setFiltersOpen(true)} className="btn-secondary" style={{ marginBottom: '20px', display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
          <SlidersHorizontal size={15} /> {t('toolbar.filters')}
          {activeFilterCount > 0 && <span style={{ background: 'var(--accent-primary)', color: 'white', fontSize: '11px', fontWeight: 800, borderRadius: '999px', minWidth: '18px', height: '18px', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 5px' }}>{activeFilterCount}</span>}
        </button>
      ) : (
        <div className="glass-card" style={{ display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap', padding: '14px 20px', borderRadius: '16px', marginBottom: '20px' }}>
          {toolbarContent}
        </div>
      )}

      {activeFilterCount > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '20px' }}>
          <button onClick={onClearAll} style={{ background: 'none', border: 'none', color: 'var(--accent-primary)', fontWeight: 700, fontSize: '12px', cursor: 'pointer' }}>
            {t('toolbar.clearAll')}
          </button>
        </div>
      )}

      <AnimatePresence>
        {isMobile && filtersOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}
              onClick={() => setFiltersOpen(false)}
              style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(6px)' }}
            />
            <motion.div
              role="dialog" aria-modal="true" aria-label={t('toolbar.filters')}
              initial={reducedMotion ? { opacity: 0 } : { y: '100%' }}
              animate={reducedMotion ? { opacity: 1 } : { y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { y: '100%' }}
              transition={reducedMotion ? { duration: 0.15 } : { type: 'spring', stiffness: 380, damping: 36, mass: 0.9 }}
              style={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 1001, maxHeight: '80vh', background: 'var(--bg-card)', borderRadius: '24px 24px 0 0', display: 'flex', flexDirection: 'column', boxShadow: '0 -10px 40px rgba(0,0,0,0.2)', overflowY: 'auto' }}
            >
              <div style={{ display: 'flex', justifyContent: 'center', padding: '10px 0 2px' }}>
                <div style={{ width: '36px', height: '4px', borderRadius: '999px', background: 'var(--border)' }} />
              </div>
              <div style={{ padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-light)' }}>
                <h2 style={{ fontSize: '16px', fontWeight: 800, color: 'var(--text-primary)' }}>{t('toolbar.filters')}</h2>
                <button onClick={() => setFiltersOpen(false)} style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-light)', borderRadius: '8px', width: '32px', height: '32px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}>
                  <X size={16} />
                </button>
              </div>
              <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
                {toolbarContent}
              </div>
              <div style={{ padding: '16px 20px', borderTop: '1px solid var(--border-light)' }}>
                <button className="btn-primary" style={{ width: '100%', justifyContent: 'center' }} onClick={() => setFiltersOpen(false)}>
                  <Check size={14} /> {t('toolbar.applyFilters')}
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </>
  );
}

function chipStyle(active) {
  return {
    padding: '6px 12px', borderRadius: '999px', fontSize: '12px', fontWeight: 600,
    cursor: 'pointer', border: '1px solid var(--border-light)',
    background: active ? 'var(--accent-light)' : 'var(--bg-secondary)',
    color: active ? 'var(--accent-primary)' : 'var(--text-muted)',
  };
}
