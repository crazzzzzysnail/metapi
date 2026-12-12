import { useState, useMemo } from 'react';
import { VChart } from '@visactor/react-vchart';
import { useThemeLabelColor } from '../useThemeLabelColor.js';
import { useCurrency } from '../../currencyContext.js';
import { formatAmountInCurrency } from '../../numberFormat.js';

interface SiteDistributionData {
  siteName: string;
  platform: string;
  totalBalance: number;
  totalSpend: number;
  accountCount: number;
  /**
   * F3：后端站点统计快照本来就带这两个字段（siteStatsSnapshotService 的
   * distribution 行），此前被这里的 props 类型挡在门外，于是图表只能硬编码 $。
   * 有 siteId 才能按站取汇率；cnyPerUsd 是后端给的该站汇率快照，作为兜底来源。
   */
  siteId?: number;
  cnyPerUsd?: number | null;
}

interface SiteDistributionChartProps {
  data: SiteDistributionData[];
  loading?: boolean;
}

type ViewMode = 'balance' | 'spend';

function coerceDatumRecord(datum: unknown): Record<string, unknown> {
  return datum && typeof datum === 'object' ? datum as Record<string, unknown> : {};
}

function safeNumber(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) return 0;
  return value;
}

function SkeletonCircle() {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '40px 0',
      }}
    >
      <div
        className="skeleton"
        style={{
          width: 200,
          height: 200,
          borderRadius: '50%',
        }}
      />
      <div style={{ marginLeft: 32, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {[...Array(4)].map((_, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="skeleton" style={{ width: 12, height: 12, borderRadius: 3 }} />
            <div className="skeleton" style={{ width: 80 + i * 10, height: 12 }} />
          </div>
        ))}
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="empty-state" style={{ padding: 40 }}>
      <div style={{ margin: '0 auto 16px', width: 64, height: 64, opacity: 0.35 }}>
        <svg
          width="64"
          height="64"
          fill="none"
          viewBox="0 0 24 24"
          stroke="var(--color-text-muted)"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.2}
            d="M11 3.055A9.001 9.001 0 1020.945 13H11V3.055z"
          />
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.2}
            d="M20.488 9H15V3.512A9.025 9.025 0 0120.488 9z"
          />
        </svg>
      </div>
      <div className="empty-state-title" style={{ marginBottom: 4 }}>
        暂无站点数据
      </div>
      <div className="empty-state-desc">添加站点后将自动展示分布图表</div>
    </div>
  );
}

export default function SiteDistributionChart({ data, loading }: SiteDistributionChartProps) {
  const [viewMode, setViewMode] = useState<ViewMode>('balance');
  const labelColor = useThemeLabelColor();
  const { currency, getSiteRate } = useCurrency();

  /**
   * F3：按站点汇率把美元换算成当前显示币种。
   *
   * 汇率优先取 context（顶栏切换后全站同一份），退回快照行里带的 cnyPerUsd。
   * 充值价未知时**保留美元并标注**，不贴 ¥ —— 与模型广场、日志同一判据：
   * 一个看起来可信的错数比"这是美元"更危险。
   */
  const formatSiteValue = (item: SiteDistributionData, usd: number): string => {
    if (currency === 'USD') return formatAmountInCurrency(usd, 'USD');
    const rate = getSiteRate(item.siteId) ?? (Number(item.cnyPerUsd) > 0 ? Number(item.cnyPerUsd) : null);
    if (rate == null) return `${formatAmountInCurrency(usd, 'USD')}（充值价未知）`;
    return formatAmountInCurrency(usd * rate, 'CNY');
  };

  const chartData = useMemo(() => {
    if (!data || data.length === 0) return [];
    return data.map((item) => ({
      siteName: item.siteName,
      platform: item.platform,
      // 图表内部比较/排序仍用美元原值；只有展示文本才换算（否则不同汇率的站会被混着排）
      value: safeNumber(viewMode === 'balance' ? item.totalBalance : item.totalSpend),
      accountCount: safeNumber(item.accountCount),
      // tooltip 换算要用到站点汇率，所以把原始行一起带上（不展示，仅供格式化取值）
      source: item,
    }));
    // currency/getSiteRate 进入依赖：切币种后 tooltip 文本必须重算，
    // 否则图例已变、悬停仍是旧币种。
  }, [data, viewMode, currency, getSiteRate]);

  const hasData = chartData.length > 0 && chartData.some((d) => d.value > 0);
  const positiveSlices = useMemo(() => chartData.filter((item) => item.value > 0), [chartData]);

  const PIE_COLORS = ['#4f46e5', '#06b6d4', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6'];

  const spec = useMemo(() => {
    if (!hasData) return null;

    return {
      type: 'pie' as const,
      data: [{ id: 'siteData', values: positiveSlices }],
      valueField: 'value',
      categoryField: 'siteName',
      outerRadius: 0.8,
      innerRadius: 0.55,
      pie: { style: { cornerRadius: 4, padAngle: 0.02 } },
      label: { visible: positiveSlices.length <= 8, position: 'outside', formatter: '{_percent_}%', style: { fill: labelColor } },
      legends: { visible: false },
      tooltip: {
        mark: {
          content: [
            {
              key: (datum: unknown) => {
                const item = coerceDatumRecord(datum);
                return String(item.siteName || '-');
              },
              value: (datum: unknown) => {
                const item = coerceDatumRecord(datum);
                const val = safeNumber(item.value);
                // F3：按该站汇率换算，不再硬编码 $
                return formatSiteValue(item.source as SiteDistributionData, val);
              },
            },
            {
              key: '占比',
              value: (datum: unknown) => {
                const item = coerceDatumRecord(datum);
                const pct = safeNumber(item._percent_);
                return `${pct.toFixed(1)}%`;
              },
            },
            {
              key: '账户数',
              value: (datum: unknown) => {
                const item = coerceDatumRecord(datum);
                return String(item.accountCount || 0);
              },
            },
          ] as any,
        },
      },
      color: PIE_COLORS,
      animation: true,
      background: 'transparent',
    };
  }, [positiveSlices, hasData, labelColor]);

  return (
    <div
      className="chart-container animate-fade-in"
      style={{ padding: 20 }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 16,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 14,
            fontWeight: 600,
            color: 'var(--color-text-primary)',
          }}
        >
          <svg
            width="16"
            height="16"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M11 3.055A9.001 9.001 0 1020.945 13H11V3.055z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M20.488 9H15V3.512A9.025 9.025 0 0120.488 9z"
            />
          </svg>
          站点分布
        </div>

        {/* Toggle buttons */}
        <div
          style={{
            display: 'flex',
            gap: 0,
            background: 'var(--color-bg)',
            borderRadius: 'var(--radius-sm)',
            padding: 3,
            border: '1px solid var(--color-border-light)',
          }}
        >
          <button
            onClick={() => setViewMode('balance')}
            style={{
              padding: '5px 14px',
              fontSize: 12,
              fontWeight: 500,
              border: 'none',
              borderRadius: 'calc(var(--radius-sm) - 2px)',
              cursor: 'pointer',
              transition: 'all 0.2s ease',
              background: viewMode === 'balance' ? 'var(--color-primary)' : 'transparent',
              color: viewMode === 'balance' ? '#ffffff' : 'var(--color-text-secondary)',
              boxShadow: viewMode === 'balance' ? 'var(--shadow-sm)' : 'none',
            }}
          >
            余额分布
          </button>
          <button
            onClick={() => setViewMode('spend')}
            style={{
              padding: '5px 14px',
              fontSize: 12,
              fontWeight: 500,
              border: 'none',
              borderRadius: 'calc(var(--radius-sm) - 2px)',
              cursor: 'pointer',
              transition: 'all 0.2s ease',
              background: viewMode === 'spend' ? 'var(--color-primary)' : 'transparent',
              color: viewMode === 'spend' ? '#ffffff' : 'var(--color-text-secondary)',
              boxShadow: viewMode === 'spend' ? 'var(--shadow-sm)' : 'none',
            }}
          >
            消耗分布
          </button>
        </div>
      </div>

      {/* Content */}
      {loading ? (
        <SkeletonCircle />
      ) : !hasData ? (
        <EmptyState />
      ) : (
        <div>
          <div style={{ width: '100%', height: 300 }}>
            {spec && <VChart spec={spec} style={{ width: '100%', height: '100%' }} />}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', marginTop: 10, padding: '0 4px' }}>
            {chartData.map((d) => (
              <span key={d.siteName} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--color-text-secondary)' }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: d.value > 0 ? PIE_COLORS[positiveSlices.indexOf(d) % PIE_COLORS.length] : 'var(--color-text-muted)', flexShrink: 0 }} />
                <span title={d.siteName} style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.siteName}</span>
                <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: 'var(--color-text-primary)' }}>
                  {formatSiteValue(d.source, d.value)}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
