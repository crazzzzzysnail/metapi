import { formInputStyle } from '../components/formStyles.js';
/**
 * @Author: 橘子
 * @Project_description: Metapi 站点管理页
 * @Description: 代码是我抄的，不会也是真的
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import CheckinDetectionPanel from './sites/CheckinDetectionPanel.js';
import type { CheckinDetection } from '../../shared/checkinDetection.js';
import { api, type ProxyPoolEntry, type SiteCheckinPreset } from '../api.js';
import { fetchProxyPoolQuietly } from './helpers/proxyPoolFetch.js';
import { getAuthToken } from '../authSession.js';
import { getBrand } from '../components/BrandIcon.js';
import CenteredModal from '../components/CenteredModal.js';
import ResponsiveFilterPanel from '../components/ResponsiveFilterPanel.js';
import ResponsiveBatchActionBar from '../components/ResponsiveBatchActionBar.js';
import { useToast } from '../components/Toast.js';
import ModernSelect from '../components/ModernSelect.js';
import { MobileCard, MobileField } from '../components/MobileCard.js';
import ResponsiveFormGrid from '../components/ResponsiveFormGrid.js';
import { useIsMobile } from '../components/useIsMobile.js';
import DeleteConfirmModal from '../components/DeleteConfirmModal.js';
import SiteCreatedModal from '../components/SiteCreatedModal.js';
import { formatDateTimeLocal } from './helpers/checkinLogTime.js';
import { buildSiteFocusPath, clearFocusParams, readFocusSiteId, readPendingSiteIds, readSiteEditorIntent, type SiteEditorFocusField } from './helpers/navigationFocus.js';
import { tr } from '../i18n.js';
import { formatBalanceInline, formatBalanceOrDash, type DisplayCurrency } from '../numberFormat.js';
import { useCurrency } from '../currencyContext.js';
import { buildCustomReorderUpdates, sortItemsForDisplay, type SortMode } from './helpers/listSorting.js';
import { shouldIgnoreRowSelectionClick } from './helpers/rowSelection.js';
import { buildBatchSelectionInfo } from './helpers/batchSelectionInfo.js';
import { balanceUnavailableHint } from './helpers/balanceAvailability.js';
import { resolveInitialConnectionSegment } from './helpers/defaultConnectionSegment.js';
import { formatCustomCurrencyAmount } from './helpers/upstreamCurrencyDisplay.js';
import {
  buildSiteSaveAction,
  emptySiteApiEndpoint,
  emptySiteCustomHeader,
  emptySiteForm,
  serializeSiteApiEndpoints,
  serializeSiteCustomHeaders,
  siteFormFromSite,
  type SiteEditorState,
  type SiteApiEndpointField,
  type SiteForm,
} from './helpers/sitesEditor.js';
import {
  detectSiteInitializationPreset,
  getSiteInitializationPreset,
  listSiteInitializationPresets,
} from '../../shared/siteInitializationPresets.js';
import { analyzePrimarySiteUrl } from '../../shared/sitePrimaryUrl.js';
import {
  buildBatchProxyFields,
  proxyPoolLabel,
  proxyPoolOptionLabel,
  resolveEffectiveProxy,
  type ProxyPoolSummary,
} from './helpers/proxySelection.js';

type SiteSubscriptionSummary = {
  activeCount: number;
  totalUsedUsd: number;
  totalMonthlyLimitUsd?: number | null;
  totalRemainingUsd?: number | null;
  nextExpiresAt?: string | null;
  planNames?: string[];
  updatedAt?: number | null;
};

type SiteRow = {
  id: number;
  name: string;
  url: string;
  externalCheckinUrl?: string | null;
  checkinPreset?: string | null;
  checkinDetection?: CheckinDetection | null;
  platform?: string;
  status?: string;
  proxyUrl?: string | null;
  proxyId?: number | null;
  useSystemProxy?: boolean;
  customHeaders?: string | null;
  customHeadersOverrideRequestHeaders?: boolean | null;
  globalWeight?: number;
  maxConcurrency?: number;
  isPinned?: boolean;
  sortOrder?: number;
  totalBalance?: number;
  /** F8：汇总余额的可得性（由该站点各连接证据归并而来）。 */
  balanceAvailability?: 'known' | 'unavailable' | 'not-applicable' | 'unknown';
  /** 不可得时的原因码，仅供余额格的 tooltip 使用。 */
  balanceAvailabilityReason?: string | null;
  /** F8：该站点存在无限配额连接（余额格画 ∞）。 */
  balanceUnlimitedQuota?: boolean;
  /** F8 第 3 期：该站点是否整体不计入总余额合计。 */
  excludeFromTotalBalance?: boolean;
  /** F8 第 3 期：'none' 表示该站点压根没有余额接口（null 等价 auto）。 */
  balanceCapability?: string | null;
  /** S6 / T8.9：站点计费档案（充值价/标尺/上游展示口径及其来源）。缺省表示从未探测。 */
  billingProfile?: {
    cnyPerUsd: number | null;
    rateSource: 'auto' | 'manual' | null;
    quotaPerUnit: number | null;
    quotaSource: 'auto' | 'manual' | null;
    capturedAt: string | null;
    /** 上游展示口径：USD / CNY / CUSTOM / TOKENS；null = 未探测。 */
    quotaDisplayType?: string | null;
    /** CUSTOM 模式下上游自己用的符号（自由文本）。 */
    customCurrencySymbol?: string | null;
    /** CUSTOM 模式下每 1 USD 等于多少自定义单位。 */
    customCurrencyExchangeRate?: number | null;
    /** 展示口径来源：auto 探测 / manual 手填 / null 未知。 */
    displaySource?: 'auto' | 'manual' | null;
  } | null;
  subscriptionSummary?: SiteSubscriptionSummary | null;
  createdAt?: string;
  postRefreshProbeEnabled?: boolean;
  postRefreshProbeModel?: string | null;
  postRefreshProbeScope?: string | null;
  postRefreshProbeLatencyThresholdMs?: number | null;
  apiEndpoints?: Array<{
    id?: number;
    url: string;
    enabled?: boolean;
    sortOrder?: number;
    cooldownUntil?: string | null;
    lastFailureReason?: string | null;
  }>;
};

type BatchProxyMode = 'system' | 'pool' | 'custom' | 'clear';

type BatchSiteSettingsForm = {
  applyGlobalWeight: boolean;
  globalWeight: string;
  /** 是否应用代理批量设置；未勾选=保持现状（不下发代理字段） */
  applyProxy: boolean;
  /** 代理生效模式单选；勾选代理开关后默认"使用系统代理"；草稿跨模式切换保留不清空 */
  proxyMode: BatchProxyMode;
  proxyUrl: string;
  /** 池模式选中的条目 id；跨模式切换保留不清空，与 proxyUrl 草稿策略一致 */
  proxyId: number | null;
};

/** 校验自定义代理地址：协议需与服务端 SUPPORTED_PROXY_PROTOCOLS 一致（http/https/socks 系列） */
function isValidSiteProxyUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']
      .includes(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

function getSiteRuntimeStatusRank(site: SiteRow): number {
  return site.status === 'disabled' ? 3 : 0;
}

/**
 * 站点代理生效态。优先级与运行时 resolveHolderProxyUrl 一致：
 * 自定义 > 代理池 > 系统代理（勾选才用）；皆空=直连。proxyPool 为空数组时池引用不可解析。
 */
function resolveSiteProxyMode(
  site: Pick<SiteRow, 'proxyUrl' | 'proxyId' | 'useSystemProxy'>,
  pool: ProxyPoolSummary[],
): 'custom' | 'pool' | 'system' | 'direct' {
  return resolveEffectiveProxy(site, pool);
}

/** 编辑弹窗里“当前生效”一行文本；池名取池内备注 */
function describeEffectiveProxy(
  site: Pick<SiteRow, 'proxyUrl' | 'proxyId' | 'useSystemProxy'>,
  pool: ProxyPoolSummary[],
): string {
  const mode = resolveSiteProxyMode(site, pool);
  if (mode === 'custom') return '自定义代理地址';
  if (mode === 'pool') return `代理池 · ${proxyPoolLabel(pool, site.proxyId)}`;
  if (mode === 'system') return '系统代理（默认条目）';
  return '直连（未设置任何代理）';
}

function hasConfiguredCustomHeaders(customHeaders?: string | null): boolean {
  return typeof customHeaders === 'string' && customHeaders.trim().length > 0;
}

function getConfiguredSiteApiEndpoints(site?: Pick<SiteRow, 'apiEndpoints'> | null) {
  return Array.isArray(site?.apiEndpoints)
    ? site.apiEndpoints.filter((item) => typeof item?.url === 'string' && item.url.trim())
    : [];
}

function buildSiteApiEndpointSummary(site?: Pick<SiteRow, 'apiEndpoints'> | null): string {
  const endpoints = getConfiguredSiteApiEndpoints(site);
  if (endpoints.length <= 0) return '跟随主站点 URL';
  const enabledCount = endpoints.filter((item) => item.enabled !== false).length;
  return `${enabledCount}/${endpoints.length} 条启用`;
}

// T8.1 / N3：改为转调统一的金额格式化，保留函数名以免动到 7 处调用点。
// 精度从"恒定 2 位"变成按量级分档（≥1000→2、≥1→3、否则 6），
// 这样 $0.00001/M 这类极小单价不会全显示成 $0.00。
function formatUsd(
  value: number | null | undefined,
  currency: DisplayCurrency,
  rate: number | null,
): string {
  // 一-1：余额列固定 2 位小数，只有小于 1 才展开有效位数。
  // 2026-11-12：余额与订阅额度都属于"站点自己的美元账"，必须按该站汇率换算；
  // 充值价未知时退回纯美元数字——本页有独立「汇率」列做黄色提示，金额后面
  // 再缀「（充值价未知）」会让整列被重复文字淹没（用户实测反馈）。
  return formatBalanceInline(value, currency, rate);
}

// F8：破折号占位符已收进 numberFormat.formatBalanceOrDash，本页不再单独定义。

function resolveSiteCreatedSessionLabel(platform?: string | null): string {
  const normalized = String(platform || '').trim().toLowerCase();
  if (normalized === 'codex') return '添加 OAuth 连接';
  return '添加账号（用户名密码登录）';
}

/**
 * 跳转到站点对应的连接补全流程。
 */
function buildSiteConnectionSearchParams(input: {
  siteId: number;
  initializationPresetId?: string | null;
}) {
  const params = new URLSearchParams({
    create: '1',
    siteId: String(input.siteId),
  });
  if (input.initializationPresetId) {
    params.set('initPreset', input.initializationPresetId);
  }
  return params;
}

function formatSubscriptionDate(value?: string | null): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toISOString().slice(0, 10);
}

function formatRemainingDuration(value?: string | null): string | null {
  if (!value) return null;
  const targetMs = Date.parse(value);
  if (!Number.isFinite(targetMs)) return null;
  const deltaMs = targetMs - Date.now();
  if (deltaMs <= 0) return '已到期';

  const minuteMs = 60 * 1000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  if (deltaMs >= dayMs) return `剩余${Math.ceil(deltaMs / dayMs)}天`;
  if (deltaMs >= hourMs) return `剩余${Math.ceil(deltaMs / hourMs)}小时`;
  if (deltaMs >= minuteMs) return `剩余${Math.ceil(deltaMs / minuteMs)}分钟`;
  return `剩余${Math.max(1, Math.ceil(deltaMs / 1000))}秒`;
}

function buildSubscriptionInlineValue(
  summary: SiteSubscriptionSummary | null | undefined,
  currency: DisplayCurrency,
  rate: number | null,
): string | null {
  if (!summary) return null;
  const remainingValue = typeof summary.totalRemainingUsd === 'number' && Number.isFinite(summary.totalRemainingUsd)
    ? formatUsd(summary.totalRemainingUsd, currency, rate)
    : '--';
  const remainingDuration = formatRemainingDuration(summary.nextExpiresAt);
  const remainingSuffix = remainingDuration ? `（${remainingDuration}）` : '';
  // 判空用原始数值，不用格式化后的文本：切到人民币后文本会多出符号与「充值价未知」后缀。
  const usedNumber = Number(summary.totalUsedUsd);
  if ((!Number.isFinite(usedNumber) || usedNumber === 0) && remainingValue === '--' && !remainingSuffix) return null;
  return `${remainingValue}${remainingSuffix}`;
}

function buildSubscriptionTooltip(
  summary: SiteSubscriptionSummary | null | undefined,
  currency: DisplayCurrency,
  rate: number | null,
): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.activeCount > 0) parts.push(`生效订阅 ${summary.activeCount} 个`);

  const planNames = Array.isArray(summary.planNames)
    ? summary.planNames.filter((item) => typeof item === 'string' && item.trim())
    : [];
  if (planNames.length > 0) parts.push(`套餐 ${planNames.join(' / ')}`);

  if (typeof summary.totalRemainingUsd === 'number' && Number.isFinite(summary.totalRemainingUsd)) {
    parts.push(`订阅余额 ${formatUsd(summary.totalRemainingUsd, currency, rate)}`);
  }
  parts.push(`已用 ${formatUsd(summary.totalUsedUsd, currency, rate)}`);

  if (typeof summary.totalMonthlyLimitUsd === 'number' && Number.isFinite(summary.totalMonthlyLimitUsd)) {
    parts.push(`总额度 ${formatUsd(summary.totalMonthlyLimitUsd, currency, rate)}`);
  }

  const remainingDuration = formatRemainingDuration(summary.nextExpiresAt);
  if (remainingDuration) parts.push(remainingDuration);

  if (summary.nextExpiresAt) parts.push(`到期 ${formatSubscriptionDate(summary.nextExpiresAt)}`);

  return parts.join(' | ');
}

/**
 * 上游展示口径（S6）：把 USD 金额换算成"上游页面会显示的数字"。
 * 判据、格式、空符号处理全部走共享出口 upstreamCurrencyDisplay —— 与日志页同一实现，
 * 避免"同一个数在两页显示成不同格式"。只在 CUSTOM 口径返回，其余（USD/CNY/TOKENS）为 null。
 */
function buildUpstreamDisplayAmount(
  profile: { quotaDisplayType?: string | null; customCurrencySymbol?: string | null; customCurrencyExchangeRate?: number | null } | null | undefined,
  usd: number | null | undefined,
): string | null {
  if (!profile) return null;
  if (String(profile.quotaDisplayType || '').toUpperCase() !== 'CUSTOM') return null;
  return formatCustomCurrencyAmount(profile.customCurrencySymbol, profile.customCurrencyExchangeRate, usd);
}

function SiteBalanceDisplay(props: {
  siteId: number;
  balance?: number | null;
  summary?: SiteSubscriptionSummary | null;
  /** 站点行自带的汇率；禁用站点不在 context 的活跃集里，只能从这里取。 */
  rowRate?: number | null;
  /** S6：站点计费档案，用于标出"上游显示成多少自定义单位"。 */
  billingProfile?: {
    quotaDisplayType?: string | null;
    customCurrencySymbol?: string | null;
    customCurrencyExchangeRate?: number | null;
  } | null;
  /** F8：服务端归并出的余额可得性；'unknown'/缺省表示无法判定，按原样显示数字。 */
  balanceAvailability?: 'known' | 'unavailable' | 'not-applicable' | 'unknown';
  /** 不可得时的原因码（服务端给），只用于 tooltip 说明，不进正文。 */
  balanceAvailabilityReason?: string | null;
  /** F8：无限配额 → ∞；与连接管理页的 isUnlimitedQuota 同一语义。 */
  balanceUnlimitedQuota?: boolean;
  align?: 'start' | 'end';
}) {
  const { currency, getSiteRate } = useCurrency();
  const { siteId, balance, summary, rowRate, align = 'start' } = props;
  const explicitRate = Number(rowRate);
  // 优先用行数据（覆盖禁用站点），其次回落到 context 的活跃站点汇率表。
  const rate = Number.isFinite(explicitRate) && explicitRate > 0 ? explicitRate : getSiteRate(siteId);
  // F8 第 1 期：服务端说"这个站点一条余额都没读到过"时才出占位符。
  // 两个约束与连接管理页保持一致：availability 为 'known'（读到过）就显示数字；
  // 金额非零就显示数字 —— 非零说明有旁路写过真实余额，藏起来比显示稍旧的值更糟。
  const unlimitedBalance = !!props.balanceUnlimitedQuota;
  const neverReadBalance = !unlimitedBalance
    && props.balanceAvailability !== 'known'
    && !(Number(balance) > 0);
  // 与连接管理页共用同一个出口：占位符判定（含"非零一律照常显示"）只在 numberFormat 里写一次
  const walletBalanceText = formatBalanceOrDash(balance, {
    currency,
    cnyPerUsd: rate,
    neverRead: neverReadBalance,
    unlimited: unlimitedBalance,
  });
  // 破折号必须能自解释，否则用户只知道"没数字"。原因只挂 tooltip（F6 约定：不进正文）。
  // 文案表与连接管理页同源（balanceAvailability.ts 的 balanceUnavailableHint）：
  // 两处各写一份 reason → 中文的映射迟早分叉，故按同一形状造证据对象后复用那个出口。
  const neverReadHint = neverReadBalance
    ? balanceUnavailableHint({
        balanceEvidence: { status: props.balanceAvailability ?? null, reason: props.balanceAvailabilityReason ?? null },
      })
    : unlimitedBalance ? tr('无限配额，不受额度约束') : null;
  const subscriptionValue = buildSubscriptionInlineValue(summary, currency, rate);
  const tooltip = buildSubscriptionTooltip(summary, currency, rate);
  // S6：上游页面按自定义货币显示时，把那个数字也标出来（与 metapi 的 USD/CNY 并存）。
  const upstreamDisplay = buildUpstreamDisplayAmount(props.billingProfile, Number(balance));
  // 有自定义货币读数时：分两排展示且**左对齐**（用户 2026-11-23 定）。
  // 桌面余额列默认右对齐（align-end），这里覆盖成左对齐，让第一排余额、
  // 第二排自定义货币读数都贴左，读数不再挤在余额同一行末尾。
  const stackUpstream = upstreamDisplay != null;

  return (
    <div
      className={`site-balance-inline ${!stackUpstream && align === 'end' ? 'align-end' : ''}`.trim()}
    >
      <span className="site-balance-primary" title={neverReadHint || undefined}>{walletBalanceText}</span>
      {upstreamDisplay ? (
        <span
          className="site-balance-upstream"
          style={{
            // flexBasis 100% → 独占第二排；textAlign left → 左对齐；marginLeft 0 → 与第一排文字对齐
            flexBasis: '100%',
            textAlign: 'left',
            fontSize: 12,
            color: 'var(--color-text-muted)',
          }}
          title={tr('站点自定义货币显示读数')}
        >
          {upstreamDisplay}
        </span>
      ) : null}
      {subscriptionValue ? (
        <>
          <span className="site-balance-divider">/</span>
          <span
            className="site-balance-subscription"
            data-tooltip={tooltip || undefined}
            data-tooltip-align={align === 'end' ? 'end' : 'start'}
            data-tooltip-side="top"
            tabIndex={tooltip ? 0 : undefined}
          >
            {subscriptionValue}
          </span>
        </>
      ) : null}
    </div>
  );
}

const platformColors: Record<string, string> = {
  'new-api': 'badge-info',
  'one-api': 'badge-success',
  anyrouter: 'badge-warning',
  veloera: 'badge-warning',
  'one-hub': 'badge-muted',
  'done-hub': 'badge-muted',
  sub2api: 'badge-muted',
  orcarouter: 'badge-warning',
  cheaperinference: 'badge-warning',
  openai: 'badge-success',
  codex: 'badge-success',
  claude: 'badge-warning',
  gemini: 'badge-info',
  cliproxyapi: 'badge-info',
};

const SITE_PLATFORM_OPTIONS = [
  { value: '', label: '平台类型（可自动检测）' },
  { value: 'new-api', label: 'new-api', description: '聚合面板，适合多渠道统一管理' },
  { value: 'one-api', label: 'one-api', description: '经典聚合面板，常见于通用 OpenAI 中转' },
  { value: 'anyrouter', label: 'anyrouter', description: 'any大善人今天还能用吗' },
  { value: 'veloera', label: 'veloera', description: 'Veloera 兼容站点，常见于聚合代理场景' },
  { value: 'one-hub', label: 'one-hub', description: '聚合面板，偏向多账号统一管理' },
  { value: 'done-hub', label: 'done-hub', description: '聚合面板，适合统一转发与管理' },
  { value: 'sub2api', label: 'sub2api', description: '订阅式中转面板，可同步套餐与余额信息' },
  { value: 'orcarouter', label: 'orcarouter', description: 'OrcaRouter 官方 OpenAI 兼容网关，sk-orca- API Key 直连' },
  { value: 'cheaperinference', label: 'cheaperinference', description: 'Cheaper Inference 官方 OpenAI 兼容网关，ci_live_ API Key 直连' },
  { value: 'openai', label: 'openai', description: '通用 OpenAI 兼容接口，手填 Base URL 即可' },
  { value: 'codex', label: 'codex', description: 'Codex OAuth / Session 优先入口' },
  { value: 'claude', label: 'claude', description: '通用 Claude / Anthropic 兼容接口' },
  { value: 'gemini', label: 'gemini', description: '通用 Gemini / Google AI 兼容接口' },
  { value: 'cliproxyapi', label: 'cliproxyapi', description: 'CPA接入口' },
];

const CHECKIN_AUTOMATION_MODE_LABELS = new Map([
  ['automatic', '自动签到'],
  ['recognize_only', '仅识别'],
  ['conditional', '条件自动签到'],
]);

const CHECKIN_REWARD_KIND_LABELS = new Map([
  ['balance', '余额'],
  ['points', '积分'],
  ['welfare', '福利金'],
  ['expiring', '限时额度'],
]);

/** Return whether the site is configured to use a concrete check-in preset. */
function isNamedCheckinPreset(preset: string | null | undefined): boolean {
  return !!preset && preset !== 'auto' && preset !== 'none';
}

type SiteCheckinCatalogue =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; presets: SiteCheckinPreset[] };

export default function Sites() {
  const location = useLocation();
  const navigate = useNavigate();
  // F7：探测/手动改完汇率后要让汇率表立即重拉，否则表格徽标与顶栏「已排除 N 站」
  // 都还停在旧值，得刷新整页才更新。
  const { refresh: refreshRates } = useCurrency();
  const [sites, setSites] = useState<SiteRow[]>([]);
  const [proxyPool, setProxyPool] = useState<ProxyPoolEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>('custom');
  const [highlightSiteId, setHighlightSiteId] = useState<number | null>(null);
  const [editor, setEditor] = useState<SiteEditorState | null>(null);
  const apiEndpointDraftIdRef = useRef(0);
  const createApiEndpointDraftId = () => {
    apiEndpointDraftIdRef.current += 1;
    return `site-api-endpoint-draft-${apiEndpointDraftIdRef.current}`;
  };
  const createEmptyApiEndpointRow = (): SiteApiEndpointField => ({
    ...emptySiteApiEndpoint(),
    draftId: createApiEndpointDraftId(),
  });
  const hydrateSiteForm = (value: SiteForm): SiteForm => {
    const sourceRows = value.apiEndpoints.length > 0 ? value.apiEndpoints : [createEmptyApiEndpointRow()];
    return {
      ...value,
      apiEndpoints: sourceRows.map((endpoint) => ({
        ...endpoint,
        draftId: endpoint.draftId || createApiEndpointDraftId(),
      })),
    };
  };
  const createEmptySiteForm = (): SiteForm => hydrateSiteForm(emptySiteForm());
  const [form, setForm] = useState<SiteForm>(() => createEmptySiteForm());
  const [checkinCatalogue, setCheckinCatalogue] = useState<SiteCheckinCatalogue>({ status: 'loading' });
  const [detecting, setDetecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [togglingSiteId, setTogglingSiteId] = useState<number | null>(null);
  const [orderingSiteId, setOrderingSiteId] = useState<number | null>(null);
  const [pinningSiteId, setPinningSiteId] = useState<number | null>(null);
  const [togglingBalanceSiteId, setTogglingBalanceSiteId] = useState<number | null>(null);
  const [togglingBalanceCapabilitySiteId, setTogglingBalanceCapabilitySiteId] = useState<number | null>(null);
  const [selectedSiteIds, setSelectedSiteIds] = useState<number[]>([]);
  const [expandedSiteIds, setExpandedSiteIds] = useState<number[]>([]);
  const [createdSiteForChoice, setCreatedSiteForChoice] = useState<{
    id: number;
    name: string;
    platform?: string | null;
    initializationPresetId?: string | null;
  } | null>(null);
  const [selectedInitializationPresetId, setSelectedInitializationPresetId] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const [showMobileTools, setShowMobileTools] = useState(false);
  const [batchActionLoading, setBatchActionLoading] = useState(false);
  const [batchSettingsOpen, setBatchSettingsOpen] = useState(false);
  const [batchSettingsForm, setBatchSettingsForm] = useState<BatchSiteSettingsForm>({
    applyGlobalWeight: false,
    globalWeight: '',
    applyProxy: false,
    proxyMode: 'system',
    proxyUrl: '',
    proxyId: null,
  });
  const [deleteConfirm, setDeleteConfirm] = useState<null | {
    mode: 'single' | 'batch';
    siteId?: number;
    siteName?: string;
    count?: number;
  }>(null);
  const lastEditorRef = useRef<SiteEditorState | null>(null);
  const loadingModelsSiteIdRef = useRef<number | null>(null);
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const highlightTimerRef = useRef<number | null>(null);
  /** F4：汇率输入框所在行的容器；focusField 为 cnyRate 时滚动到这里（弹窗内容自身不滚）。 */
  const billingRateRowRef = useRef<HTMLDivElement | null>(null);
  /** 代理区容器；focusField 为 proxy 时滚动到这里（只定位、不抢焦点） */
  const proxySectionRef = useRef<HTMLDivElement | null>(null);
  /**
   * F4：待处理的「打开编辑弹窗并定位字段」意图。
   * URL 参数是跨页传递的载体，但消费动作必须等 openEdit 真正渲染完才做，
   * 所以先落到 state，由下方 effect 在 editor 切到该站点后再执行。
   */
  const [pendingEditorFocus, setPendingEditorFocus] = useState<{ siteId: number; field: SiteEditorFocusField } | null>(null);
  /**
   * F4：一次跳转带来多个缺汇率站点时，除首个之外的待办 id。
   * 渲染成页面顶部常驻横幅（不用 toast —— message 是 string，带不了按钮）。
   */
  const [pendingRateSiteIds, setPendingRateSiteIds] = useState<number[]>([]);
  const toast = useToast();
  const [disabledModels, setDisabledModels] = useState<string[]>([]);
  const [disabledModelInput, setDisabledModelInput] = useState('');
  const [disabledModelsLoading, setDisabledModelsLoading] = useState(false);
  const [disabledModelsSaving, setDisabledModelsSaving] = useState(false);
  const [probeEnabled, setProbeEnabled] = useState(false);
  const [probeModel, setProbeModel] = useState('');
  const [probeScope, setProbeScope] = useState<'single' | 'all'>('single');
  const [probeSaving, setProbeSaving] = useState(false);
  const [probeLatencyThreshold, setProbeLatencyThreshold] = useState('0');
  // S6 / T8.10：计费参数（汇率/标尺）折叠区。空串表示"未维护"，不是 0。
  const [billingCnyRate, setBillingCnyRate] = useState('');
  const [billingQuotaPerUnit, setBillingQuotaPerUnit] = useState('');
  // S6：上游展示口径（USD/CNY/CUSTOM/TOKENS + 自定义符号/倍率）。
  // 存在的原因是部分上游把 /api/status 挡在 WAF 后，探测永远拿不到口径，
  // 而"上游按自定义货币显示"正是用户核对账单时最容易误读成"少算 N 倍"的地方，
  // 必须允许人工补上。空串 = 未设置。
  const [billingDisplayType, setBillingDisplayType] = useState('');
  const [billingCustomSymbol, setBillingCustomSymbol] = useState('');
  const [billingCustomRate, setBillingCustomRate] = useState('');
  const [billingSourceInfo, setBillingSourceInfo] = useState<{
    rateSource: 'auto' | 'manual' | null;
    quotaSource: 'auto' | 'manual' | null;
    displaySource: 'auto' | 'manual' | null;
    capturedAt: string | null;
  }>({ rateSource: null, quotaSource: null, displaySource: null, capturedAt: null });
  const [billingAdvancedOpen, setBillingAdvancedOpen] = useState(false);
  const [billingSaving, setBillingSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  type ProbeLogEntry = { time: string; text: string; color?: string };
  const [probeLog, setProbeLog] = useState<ProbeLogEntry[]>([]);
  const [probeCompleted, setProbeCompleted] = useState(false);
  const probeAbortRef = useRef<AbortController | null>(null);
  const probeLogEndRef = useRef<HTMLDivElement | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [disabledModelSearch, setDisabledModelSearch] = useState('');
  const initializationPresetOptions = useMemo(() => listSiteInitializationPresets(), []);
  const selectedInitializationPreset = useMemo(
    () => getSiteInitializationPreset(selectedInitializationPresetId),
    [selectedInitializationPresetId],
  );
  const primarySiteUrlAnalysis = useMemo(() => analyzePrimarySiteUrl(form.url), [form.url]);
  const hasVersionPath = /^\/v1(?:beta)?$/.test(primarySiteUrlAnalysis.matchedPath);
  const latestPrimarySiteUrlRef = useRef(form.url);
  const latestPlatformRef = useRef(form.platform);
  const latestCheckinPresetRef = useRef(form.checkinPreset);
  const latestInitializationPresetIdRef = useRef(selectedInitializationPresetId);

  useEffect(() => {
    latestPrimarySiteUrlRef.current = form.url;
  }, [form.url]);

  useEffect(() => {
    latestPlatformRef.current = form.platform;
  }, [form.platform]);

  useEffect(() => {
    latestCheckinPresetRef.current = form.checkinPreset;
  }, [form.checkinPreset]);

  useEffect(() => {
    latestInitializationPresetIdRef.current = selectedInitializationPresetId;
  }, [selectedInitializationPresetId]);

  useEffect(() => {
    if (!editor) {
      probeAbortRef.current?.abort();
      probeAbortRef.current = null;
    }
  }, [editor]);

  useEffect(() => () => {
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
  }, []);

  const disabledModelSet = useMemo(() => new Set(disabledModels), [disabledModels]);

  const brandGroups = useMemo(() => {
    const allModels = Array.from(new Set([...availableModels, ...disabledModels]));
    const groups = new Map<string, string[]>();
    for (const model of allModels) {
      const brand = getBrand(model);
      const brandName = brand?.name || '其他';
      if (!groups.has(brandName)) groups.set(brandName, []);
      groups.get(brandName)!.push(model);
    }
    return [...groups.entries()].sort((a, b) => {
      if (a[0] === '其他') return 1;
      if (b[0] === '其他') return -1;
      return a[0].localeCompare(b[0], undefined, { sensitivity: 'base' });
    });
  }, [availableModels, disabledModels]);

  const filteredBrandGroups = useMemo(() => {
    const q = disabledModelSearch.trim().toLowerCase();
    if (!q) return brandGroups;
    return brandGroups
      .map(([brandName, models]) => [brandName, models.filter((m) => m.toLowerCase().includes(q))] as [string, string[]])
      .filter(([, models]) => models.length > 0);
  }, [brandGroups, disabledModelSearch]);

  if (editor) lastEditorRef.current = editor;
  const activeEditor = editor || lastEditorRef.current;
  const isEditing = activeEditor?.mode === 'edit';
  const isAdding = editor?.mode === 'add';
  const editedSite = editor?.mode === 'edit' ? sites.find((site) => site.id === editor.editingSiteId) : undefined;
  const sitePlatform = form.platform.trim().toLowerCase();
  const checkinPresets = checkinCatalogue.status === 'ready'
    ? checkinCatalogue.presets.filter((preset) => preset.platform === sitePlatform)
    : [];
  const hasNamedCheckinPreset = isNamedCheckinPreset(form.checkinPreset);
  const samePlatform = sitePlatform === editedSite?.platform?.trim().toLowerCase();
  const siteIdentityUnchanged = samePlatform && form.url.trim() === editedSite?.url;
  const supportsCheckinPresets = sitePlatform === 'sub2api' || checkinPresets.length > 0 || (samePlatform && hasNamedCheckinPreset);
  const clearsCheckinPreset = !samePlatform && !supportsCheckinPresets
    && (hasNamedCheckinPreset || isNamedCheckinPreset(editedSite?.checkinPreset));


  /**
   * S6 / T8.10：编辑站点的「计费参数」区块。
   *
   * VPS 实测反馈的四点调整：
   *  - 标题去掉「（高级）」，避免用户以为这不是常规设置；
   *  - 位置从弹窗末尾移到「API 请求地址池」之前（汇率/标尺决定这个站点花多少钱，
   *    属于首要信息，不该排在最末）；
   *  - 默认折叠，展开与否由 billingAdvancedOpen 控制；
   *  - 容器、标题字号、按钮样式与「API 请求地址池」「站点自定义请求头」完全一致，
   *    不再用 borderTop + ▸/▾ 的另类写法。
   */
  const billingProfileSection = (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: 12,
        border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-sm)',
        background: 'color-mix(in srgb, var(--color-surface) 82%, transparent)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>
          {tr('计费参数')}
        </div>
        <button
          type="button"
          onClick={() => setBillingAdvancedOpen((prev) => !prev)}
          className="btn btn-ghost"
          style={{ border: '1px solid var(--color-border)' }}
        >
          {billingAdvancedOpen ? tr('收起') : tr('展开')}
        </button>
      </div>
      {!billingAdvancedOpen ? null : (
        <>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }} ref={billingRateRowRef}>
            <input
              placeholder={tr('充值价：每 1 美元额度实付人民币（如 7.3）')}
              value={billingCnyRate}
              onChange={(e) => setBillingCnyRate(e.target.value)}
              data-focus-field="cny-rate"
              style={{ ...formInputStyle, flex: '1 1 200px' }}
            />
            <input
              placeholder={tr('额度标尺（留空按平台默认）')}
              value={billingQuotaPerUnit}
              onChange={(e) => setBillingQuotaPerUnit(e.target.value)}
              style={{ ...formInputStyle, flex: '1 1 200px' }}
            />
          </div>
          {/* S6：上游展示口径。多数站探测自动填；被 WAF 挡住（探测显示"未知"）时可在此手填，
              尤其"自定义货币"的倍率——它是解释"metapi 记 USD、上游显示 ×N"读数的唯一根据。 */}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
            <div style={{ minWidth: 200, flex: '1 1 200px' }}>
              <ModernSelect
                options={[
                  { value: '', label: tr('货币展示单位：未知 / 跟随探测') },
                  { value: 'USD', label: tr('美元 USD') },
                  { value: 'CNY', label: tr('人民币 CNY') },
                  { value: 'TOKENS', label: tr('额度 TOKENS') },
                  { value: 'CUSTOM', label: tr('自定义货币 CUSTOM') },
                ]}
                value={billingDisplayType}
                onChange={(v) => setBillingDisplayType(v || '')}
                placeholder={tr('货币展示单位（留空=未知）')}
                searchable={false}
              />
            </div>
            {billingDisplayType === 'CUSTOM' ? (
              <>
                <input
                  placeholder={tr('自定义符号（如 🍊，可留空）')}
                  value={billingCustomSymbol}
                  onChange={(e) => setBillingCustomSymbol(e.target.value)}
                  style={{ ...formInputStyle, flex: '1 1 140px', minWidth: 120 }}
                />
                <input
                  placeholder={tr('每 1 美元 = 几单位（如 10）')}
                  value={billingCustomRate}
                  onChange={(e) => setBillingCustomRate(e.target.value)}
                  inputMode="decimal"
                  style={{ ...formInputStyle, flex: '1 1 160px', minWidth: 120 }}
                />
              </>
            ) : null}
          </div>
          {/* 一-3：两个输入框的"留空"含义不同，过去共用一句说明，容易被读成
              "两个都留空就是都不知道"。这里拆成逐字段标注，各自写清留空的结果。 */}
          <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
            {tr('充值价：每 1 美元额度实际支付的人民币（站点售卖价）。留空表示未知；切到人民币时，未知的站点会被排除出合计并提示数量。')}
            <br />
            {tr('额度标尺：留空则使用该平台的默认换算，不是按 0 计算。')}
            <br />
            {tr('货币展示单位：站点把金额显示成什么单位。选「自定义货币」后余额与日志会额外标出站点自定义金额。')}
            <br />
            {tr('通常由探测自动填入；上游符号为空或显示异常（如只填了空格）时默认为空，请在此手动补充符号与倍率。')}
            {billingSourceInfo.capturedAt ? (
              <>
                <br />
                {tr('最近一次探测')}：{new Date(billingSourceInfo.capturedAt).toLocaleString()}
                （{tr('当前来源')}：{tr('充值价')} {billingSourceInfo.rateSource === 'manual' ? tr('手动') : billingSourceInfo.rateSource === 'auto' ? tr('自动') : tr('未知')}
                ，{tr('标尺')} {billingSourceInfo.quotaSource === 'manual' ? tr('手动') : billingSourceInfo.quotaSource === 'auto' ? tr('自动') : tr('未知')}
                ，{tr('单位')} {billingSourceInfo.displaySource === 'manual' ? tr('手动') : billingSourceInfo.displaySource === 'auto' ? tr('自动') : tr('未知')}）
              </>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ border: '1px solid var(--color-border)' }}
              disabled={billingSaving}
              onClick={async () => {
                if (editor?.mode !== 'edit') return;
                setBillingSaving(true);
                try {
                  const res = await api.saveSiteBillingProfile(editor.editingSiteId, {
                    mode: 'probe',
                  });
                  const rate = Number(res?.profile?.cnyPerUsd);
                  setBillingCnyRate(Number.isFinite(rate) && rate > 0 ? String(rate) : '');
                  const scale = Number(res?.profile?.quotaPerUnit);
                  setBillingQuotaPerUnit(Number.isFinite(scale) && scale > 0 ? String(scale) : '');
                  setBillingDisplayType(String(res?.profile?.quotaDisplayType ?? ''));
                  setBillingCustomSymbol(String(res?.profile?.customCurrencySymbol ?? ''));
                  const customRate = Number(res?.profile?.customCurrencyExchangeRate);
                  setBillingCustomRate(Number.isFinite(customRate) && customRate > 0 ? String(customRate) : '');
                  setBillingSourceInfo({
                    rateSource: res?.profile?.rateSource ?? null,
                    quotaSource: res?.profile?.quotaSource ?? null,
                    displaySource: res?.profile?.displaySource ?? null,
                    capturedAt: res?.profile?.capturedAt ?? null,
                  });
                  // 探测结果要立刻反映到表格徽标与顶栏汇率（合计口径）：
                  // 只改弹窗内 state 的话，用户会看到"探到了新值，列表还挂着旧值"。
                  void load();
                  void refreshRates();
                  // 文案按"这次到底有没有写进上游值"区分：overrideManual 之后
                  // 仍显示手动，说明上游没给汇率、刚才那次并没有改动任何数值。
                  const probedRate = Number(res?.profile?.cnyPerUsd);
                  const probedSource = String(res?.profile?.rateSource || '');
                  if (Number.isFinite(probedRate) && probedRate > 0 && probedSource === 'auto') {
                    toast.success(`${tr('已探测到充值价')} ¥${probedRate}`);
                  } else if (Number.isFinite(probedRate) && probedRate > 0) {
                    toast.info(tr('上游未提供充值价，保留当前手动值'));
                  } else {
                    toast.info(tr('上游未提供充值价，充值价保持未知'));
                  }
                } catch (err: any) {
                  toast.error(err?.message || tr('探测失败'));
                } finally {
                  setBillingSaving(false);
                }
              }}
            >
              {billingSaving ? tr('探测中...') : tr('探测上游站点')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={billingSaving}
              onClick={async () => {
                if (editor?.mode !== 'edit') return;
                setBillingSaving(true);
                try {
                  // 空串 → null：显式清除覆盖，回到"未知"而不是提交 0
                  const parseOrNull = (raw: string): number | null => {
                    const trimmed = raw.trim();
                    if (!trimmed) return null;
                    const n = Number(trimmed);
                    return Number.isFinite(n) && n > 0 ? n : null;
                  };
                  const res = await api.saveSiteBillingProfile(editor.editingSiteId, {
                    mode: 'manual',
                    cnyPerUsd: parseOrNull(billingCnyRate),
                    quotaPerUnit: parseOrNull(billingQuotaPerUnit),
                    quotaDisplayType: billingDisplayType.trim() || null,
                    customCurrencySymbol: billingCustomSymbol.trim() || null,
                    customCurrencyExchangeRate: parseOrNull(billingCustomRate),
                  });
                  // 手动保存后把来源信息一并回填：不清空的话，行内「最近一次探测」
                  // 还挂着上次自动探测的来源，读起来像"刚保存的还是自动值"。
                  setBillingSourceInfo({
                    rateSource: res?.profile?.rateSource ?? null,
                    quotaSource: res?.profile?.quotaSource ?? null,
                    displaySource: res?.profile?.displaySource ?? null,
                    capturedAt: res?.profile?.capturedAt ?? null,
                  });
                  // 手动保存同理：徽标与顶栏汇率表立即同步。
                  void load();
                  void refreshRates();
                  toast.success(tr('计费参数已保存'));
                } catch (err: any) {
                  toast.error(err?.message || tr('保存失败'));
                } finally {
                  setBillingSaving(false);
                }
              }}
            >
              {tr('保存计费参数')}
            </button>
          </div>
        </>
      )}
    </div>
  );

  const load = async () => {
    try {
      const [rows, poolItems] = await Promise.all([
        api.getSites(),
        fetchProxyPoolQuietly(),
      ]);
      setSites(rows || []);
      setProxyPool(poolItems);
      setSelectedSiteIds((current) => current.filter((id) => (rows || []).some((site: SiteRow) => site.id === id)));
    } catch {
      toast.error('加载站点列表失败');
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!editor) return;
    const controller = new AbortController();
    const loadCheckinPresets = async () => {
      setCheckinCatalogue({ status: 'loading' });
      try {
        const presets = await api.getSiteCheckinPresets(controller.signal);
        if (!controller.signal.aborted) {
          setCheckinCatalogue(Array.isArray(presets) ? { status: 'ready', presets } : { status: 'error' });
        }
      } catch {
        if (!controller.signal.aborted) setCheckinCatalogue({ status: 'error' });
      }
    };
    void loadCheckinPresets();
    return () => controller.abort();
  }, [editor]);

  const sortedSites = useMemo(
    () => sortItemsForDisplay(
      sites,
      sortMode,
      (site) => site.totalBalance || 0,
      getSiteRuntimeStatusRank,
    ),
    [sites, sortMode],
  );
  const allVisibleSitesSelected = sortedSites.length > 0 && sortedSites.every((site) => selectedSiteIds.includes(site.id));
  // 已选 ∩ 可见：批量栏计数后缀与「只保留可见项」按钮共用（方案 A 契约的提示层）。
  // 站点页当前可见集恒等于全量，故后缀恒不出现、按钮恒不渲染；保留该派生以统一模式并防未来引入筛选时分叉。
  const selectedVisibleSiteIds = useMemo(
    () => selectedSiteIds.filter((id) => sortedSites.some((site) => site.id === id)),
    [selectedSiteIds, sortedSites],
  );

  const platformOptions = useMemo(() => {
    const current = form.platform.trim();
    const genericOptions = (!current || SITE_PLATFORM_OPTIONS.some((option) => option.value === current))
      ? SITE_PLATFORM_OPTIONS
      : [
        ...SITE_PLATFORM_OPTIONS,
        { value: current, label: `${current}（当前值）` },
      ];
    const presetOptions = initializationPresetOptions.map((preset) => ({
      value: `preset:${preset.id}`,
      label: preset.label,
      description: [
        preset.defaultUrl ? '自动填充官方地址' : '',
        preset.recommendedSkipModelFetch ? 'API Key 优先初始化' : '',
      ].filter(Boolean).join(' · '),
    }));
    return [
      genericOptions[0]!,
      ...presetOptions,
      ...genericOptions.slice(1),
    ];
  }, [form.platform, initializationPresetOptions]);
  const activeInitializationPreset = selectedInitializationPreset;
  const platformSelectValue = selectedInitializationPreset ? `preset:${selectedInitializationPreset.id}` : form.platform;

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  /**
   * F4：把 URL 里的跨页意图落到 state。
   *
   * 拆成两步是因为时序：URL 参数在首帧就有，但 openEdit 要等站点行数据到手，
   * 弹窗渲染又要再下一帧。这里只负责"记下要做什么"，真正打开/聚焦由下面两个
   * effect 各自等自己的前置条件成立。
   */
  useEffect(() => {
    const intent = readSiteEditorIntent(location.search);
    if (!intent) return;
    setPendingEditorFocus(intent);
    setPendingRateSiteIds(readPendingSiteIds(location.search));
  }, [location.search]);

  /**
   * F4：目标站点数据到手后再开编辑弹窗。
   *
   * 不能直接 openEdit 一条裸 id —— 表单字段要靠整行 SiteRow 水合，
   * 而刷新中的站点可能还没有 billingProfile，硬开会得到一个空表单的弹窗。
   *
   * 这里刻意**不清** pendingEditorFocus：那是"还要把焦点放进汇率框"的待办，
   * 由下面聚焦的 effect 消费。曾在同一拍里清掉，结果聚焦 effect 永远看到 null，
   * 表现为"弹窗开了但没定位"。
   */
  useEffect(() => {
    if (!pendingEditorFocus || !loaded) return;
    const site = sites.find((row) => row.id === pendingEditorFocus.siteId);
    if (!site) return;
    if (editor?.mode !== 'edit' || editor.editingSiteId !== site.id) {
      openEdit(site);
    }
  }, [pendingEditorFocus, loaded, sites, editor]);

  /**
   * F4：弹窗内容挂载完成后展开计费参数并把焦点放进汇率输入框。
   *
   * 必须分两拍：openEdit 会把计费参数收成折叠态，此时汇率输入框根本不在 DOM 里
   * （billingRateRowRef 为 null），所以先展开、等这一帧渲染完，下一拍才拿得到元素。
   * 依赖里带上 billingAdvancedOpen 就是为这次重跑；若直接在同一个 effect 里
   * setState 再读 ref，拿到的一定还是 null，表现为"点了没反应"。
   *
   * 元素出现后再等一个 rAF 才聚焦：CenteredModal 用 createPortal + 入场动画，
   * 同一帧内 scrollIntoView 会与动画互相打断；rAF 之后布局已稳定。
   */
  useEffect(() => {
    if (!pendingEditorFocus || pendingEditorFocus.field !== 'cnyRate') return;
    if (editor?.mode !== 'edit' || editor.editingSiteId !== pendingEditorFocus.siteId) return;
    if (!billingAdvancedOpen) {
      setBillingAdvancedOpen(true);
      return;
    }
    const container = billingRateRowRef.current;
    if (!container) return;
    const frame = window.requestAnimationFrame(() => {
      // 按标记取输入框，不靠"第一个 input"的位置假设——折叠区里以后加字段不会悄悄改焦点。
      const input = container.querySelector<HTMLInputElement>('input[data-focus-field="cny-rate"]');
      if (!input) return;
      input.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // 弹窗内没有别的抢焦点的东西（CenteredModal 不做 autofocus / 焦点陷阱），
      // 因此滚完直接聚焦不会和滚动互相打断。
      input.focus({ preventScroll: true });
    });
    setPendingEditorFocus(null);
    return () => window.cancelAnimationFrame(frame);
  }, [pendingEditorFocus, editor, billingAdvancedOpen]);

  /**
   * 代理徽标点击：编辑弹窗打开后滚动到代理区。
   * 与 cnyRate 分支的区别：代理区是弹窗顶层内容（非折叠区），开弹窗即在 DOM 里；
   * 三格共存无“单一输入框”可聚焦，故只 scrollIntoView 定位、不抢焦点。
   * 仍等一个 rAF 避开 CenteredModal 入场动画打断滚动；ref 未到则本轮不清 pending，下一帧重试。
   */
  useEffect(() => {
    if (!pendingEditorFocus || pendingEditorFocus.field !== 'proxy') return;
    if (editor?.mode !== 'edit' || editor.editingSiteId !== pendingEditorFocus.siteId) return;
    const container = proxySectionRef.current;
    if (!container) return;
    const frame = window.requestAnimationFrame(() => {
      container.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    setPendingEditorFocus(null);
    return () => window.cancelAnimationFrame(frame);
  }, [pendingEditorFocus, editor]);

  useEffect(() => {
    const focusSiteId = readFocusSiteId(location.search);
    if (!focusSiteId || !loaded) return;

    const row = rowRefs.current.get(focusSiteId);
    const cleanedSearch = clearFocusParams(location.search);
    if (!row) {
      navigate({ pathname: location.pathname, search: cleanedSearch }, { replace: true });
      return;
    }

    // F4：要求直达编辑弹窗时不再滚动表格行——马上要盖上一层弹窗，
    // 底下的平滑滚动既看不见也是白做功。高亮照旧，关掉弹窗后能认出这一行。
    if (!readSiteEditorIntent(location.search)) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    setHighlightSiteId(focusSiteId);
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightSiteId((current) => (current === focusSiteId ? null : current));
    }, 2200);

    navigate({ pathname: location.pathname, search: cleanedSearch }, { replace: true });
  }, [loaded, location.pathname, location.search, navigate, sortedSites]);

  const closeEditor = () => {
    setEditor(null);
    setForm(createEmptySiteForm());
    setSelectedInitializationPresetId(null);
  };

  const openAdd = () => {
    if (isAdding) {
      closeEditor();
      return;
    }
    setEditor({ mode: 'add' });
    setForm(createEmptySiteForm());
    setSelectedInitializationPresetId(null);
  };

  const openEdit = (site: SiteRow) => {
    setEditor({ mode: 'edit', editingSiteId: site.id });
    setForm(hydrateSiteForm(siteFormFromSite(site)));
    setSelectedInitializationPresetId(detectSiteInitializationPreset(site.url, site.platform)?.id || null);
    // Load disabled models and discovered models independently so a best-effort
    // availability fetch cannot wipe the existing disabled-model state.
    const loadSiteId = site.id;
    loadingModelsSiteIdRef.current = loadSiteId;
    setDisabledModelsLoading(true);
    setDisabledModels([]);
    setDisabledModelInput('');
    setAvailableModels([]);
    setDisabledModelSearch('');
    setProbeEnabled(!!site.postRefreshProbeEnabled);
    setProbeModel(typeof site.postRefreshProbeModel === 'string' ? site.postRefreshProbeModel : '');
    setProbeScope(site.postRefreshProbeScope === 'all' ? 'all' : 'single');
    setProbeLatencyThreshold(String(site.postRefreshProbeLatencyThresholdMs ?? 0));
    // S6 / T8.10：回填计费参数。null 一律留空串——"未维护"与"值为 0"必须可区分。
    {
      const profile = site.billingProfile;
      setBillingCnyRate(profile?.cnyPerUsd != null ? String(profile.cnyPerUsd) : '');
      setBillingQuotaPerUnit(profile?.quotaPerUnit != null ? String(profile.quotaPerUnit) : '');
      setBillingDisplayType(profile?.quotaDisplayType ?? '');
      setBillingCustomSymbol(profile?.customCurrencySymbol ?? '');
      setBillingCustomRate(profile?.customCurrencyExchangeRate != null ? String(profile.customCurrencyExchangeRate) : '');
      setBillingSourceInfo({
        rateSource: profile?.rateSource ?? null,
        quotaSource: profile?.quotaSource ?? null,
        displaySource: profile?.displaySource ?? null,
        capturedAt: profile?.capturedAt ?? null,
      });
      setBillingAdvancedOpen(false);
    }
    setProbeLog([]);
    setProbeCompleted(false);
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    let pendingLoads = 2;
    const markLoadFinished = () => {
      pendingLoads -= 1;
      if (pendingLoads <= 0 && loadingModelsSiteIdRef.current === loadSiteId) {
        setDisabledModelsLoading(false);
      }
    };

    api.getSiteDisabledModels(site.id)
      .then((disabledRes: any) => {
        if (loadingModelsSiteIdRef.current !== loadSiteId) return;
        setDisabledModels(Array.isArray(disabledRes?.models) ? disabledRes.models : []);
      })
      .catch((err: any) => {
        console.warn('Failed to load site disabled models:', err?.message || err);
      })
      .finally(markLoadFinished);

    api.getSiteAvailableModels(site.id)
      .then((availableRes: any) => {
        if (loadingModelsSiteIdRef.current !== loadSiteId) return;
        setAvailableModels(Array.isArray(availableRes?.models) ? availableRes.models : []);
      })
      .catch((err: any) => {
        console.warn('Failed to load site available models:', err?.message || err);
      })
      .finally(markLoadFinished);
  };

  /**
   * F4：「继续处理」——把队列里的下一个站点直接推进编辑态。
   *
   * 不走 navigate 再消费 URL 的原因：站点页消费完 URL 会把参数清掉，
   * 此时再跳同一串 URL 不一定触发 location 变化（同一地址不重放），
   * 直接复用内存里的 sites 更稳，也省一次渲染往返。
   * 站点已被删除时跳过它继续往后找，不让队列卡在一个不存在的 id 上。
   */
  const continuePendingRateSites = () => {
    const queue = [...pendingRateSiteIds];
    while (queue.length > 0) {
      const nextId = queue.shift() as number;
      const site = sites.find((row) => row.id === nextId);
      if (!site) continue;
      setPendingRateSiteIds(queue);
      openEdit(site);
      setPendingEditorFocus({ siteId: nextId, field: 'cnyRate' });
      return;
    }
    setPendingRateSiteIds([]);
  };

  const handleAddDisabledModel = () => {
    const model = disabledModelInput.trim();
    if (!model) return;
    if (disabledModels.includes(model)) {
      toast.info(`模型 "${model}" 已在禁用列表中`);
      setDisabledModelInput('');
      return;
    }
    setDisabledModels((prev) => [...prev, model]);
    setDisabledModelInput('');
  };

  const handleSaveDisabledModels = async () => {
    if (!editor || editor.mode !== 'edit') return;
    setDisabledModelsSaving(true);
    try {
      await api.updateSiteDisabledModels(editor.editingSiteId, disabledModels);
      try {
        await api.rebuildRoutes(false, false);
        toast.success('禁用模型列表已保存，路由已重建');
      } catch {
        toast.error('禁用模型列表已保存，但路由重建失败，请手动刷新路由');
      }
    } catch (e: any) {
      toast.error(e.message || '保存禁用模型失败');
    } finally {
      setDisabledModelsSaving(false);
    }
  };

  const handleSaveProbeSettings = async () => {
    if (!editor || editor.mode !== 'edit') return;
    setProbeSaving(true);
    try {
      await api.updateSite(editor.editingSiteId, {
        postRefreshProbeEnabled: probeEnabled,
        postRefreshProbeModel: probeModel.trim(),
        postRefreshProbeScope: probeScope,
        postRefreshProbeLatencyThresholdMs: Math.max(0, parseInt(probeLatencyThreshold, 10) || 0),
      });
      setSites((prev) => prev.map((s) => s.id === editor.editingSiteId
        ? { ...s, postRefreshProbeEnabled: probeEnabled, postRefreshProbeModel: probeModel.trim(), postRefreshProbeScope: probeScope, postRefreshProbeLatencyThresholdMs: Math.max(0, parseInt(probeLatencyThreshold, 10) || 0) }
        : s,
      ));
      toast.success('刷新后探测设置已保存');
    } catch (e: any) {
      toast.error(e.message || '保存失败');
    } finally {
      setProbeSaving(false);
    }
  };

  const handleProbeNow = async () => {
    if (!editor || editor.mode !== 'edit') return;
    const siteId = editor.editingSiteId;
    const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const addLog = (text: string, color?: string) =>
      setProbeLog((prev) => [...prev, { time: now(), text, color }]);

    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbing(true);
    setProbeLog([]);
    setProbeCompleted(false);

    try {
      const token = getAuthToken(localStorage);
      const params = new URLSearchParams({ scope: probeScope });
      if (probeScope === 'single' && probeModel.trim()) params.set('modelName', probeModel.trim());
      const threshold = parseInt(probeLatencyThreshold, 10);
      if (Number.isFinite(threshold) && threshold > 0) params.set('latencyThresholdMs', String(threshold));

      const res = await fetch(`/api/sites/${siteId}/probe-stream?${params}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        let errMsg = `连接失败 (HTTP ${res.status})`;
        try { const j = await res.json() as any; errMsg = j?.error || j?.message || errMsg; } catch { /* ignore */ }
        addLog(errMsg, 'var(--color-error, #ef4444)');
        toast.error(errMsg);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      const handleSseEvent = (type: string, rawData: string) => {
        try {
          const d = JSON.parse(rawData);
          if (type === 'start') {
            addLog(`开始探测，范围：${d.scope === 'all' ? '全部模型' : '指定模型'}，共 ${d.modelsCount} 个`);
          } else if (type === 'model') {
            const s = d.status === 'supported' ? '✓ 可用'
              : d.status === 'unsupported'
                ? (d.latencyExceeded ? `✗ 延迟超限 (${d.latencyMs}ms)` : '✗ 不可用')
              : d.status === 'skipped' ? '— 已跳过'
              : '✗ 不可用';
            const lat = d.latencyMs != null && d.status !== 'skipped' ? ` (${d.latencyMs}ms)` : '';
            const c = d.status === 'supported' ? 'var(--color-success, #22c55e)'
              : d.status === 'skipped' ? 'var(--color-text-muted)'
              : 'var(--color-error, #ef4444)';
            const reasonText = (() => {
              if (!d.reason || d.status === 'supported' || d.status === 'skipped') return '';
              const r = d.reason;
              if (/timeout/i.test(r)) return '超时';
              if (/missing credential|no.*token/i.test(r)) return '无 Token';
              if (/no compatible.*endpoint|no.*endpoint candidate/i.test(r)) return '无可用端点';
              if (/no such model|unknown model/i.test(r)) return '模型不存在';
              if (/not found/i.test(r)) return '未找到';
              if (/access denied|forbidden|permission/i.test(r)) return '无权限';
              if (/rate.?limit|too many request/i.test(r)) return '触发频率限制';
              if (/响应延迟/.test(r)) return r;
              return r.length > 60 ? r.slice(0, 57) + '…' : r;
            })();
            addLog(`${s}${lat}  ${d.modelName}${reasonText ? `  —  ${reasonText}` : ''}`, c);
            setTimeout(() => probeLogEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 30);
          } else if (type === 'action') {
            if (d.action === 'disabled') addLog(`  ↳ 已加入站点禁用列表: ${d.modelName}`, 'var(--color-text-muted)');
          } else if (type === 'complete') {
            if (d.unsupported > 0) {
              addLog(`完成：${d.probed} 个模型已探测，${d.unsupported} 个不可用已自动加入禁用列表`, 'var(--color-error, #ef4444)');
              toast.error(`${d.unsupported} 个模型不可用，已自动加入站点禁用列表`);
            } else {
              addLog(`完成：${d.probed} 个模型均可用`, 'var(--color-success, #22c55e)');
              toast.success(`探测完成：${d.probed} 个模型均可用`);
            }
            setTimeout(() => probeLogEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 30);
            // Refresh model lists to reflect probe results
            Promise.all([
              api.getSiteAvailableModels(siteId).then((res: any) => {
                setAvailableModels(Array.isArray(res?.models) ? res.models : []);
              }),
              api.getSiteDisabledModels(siteId).then((res: any) => {
                setDisabledModels(Array.isArray(res?.models) ? res.models : []);
              }),
            ]).catch(() => {}).finally(() => setProbeCompleted(true));
          } else if (type === 'error') {
            addLog(d.message || '探测失败', 'var(--color-error, #ef4444)');
            toast.error(d.message || '探测失败');
            // Refresh model state even on error
            Promise.all([
              api.getSiteAvailableModels(siteId).then((res: any) => {
                setAvailableModels(Array.isArray(res?.models) ? res.models : []);
              }),
              api.getSiteDisabledModels(siteId).then((res: any) => {
                setDisabledModels(Array.isArray(res?.models) ? res.models : []);
              }),
            ]).catch(() => {}).finally(() => setProbeCompleted(true));
          }
        } catch { /* ignore parse errors */ }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
          let eventType = 'message';
          let data = '';
          for (const line of part.split('\n')) {
            if (line.startsWith('event: ')) eventType = line.slice(7).trim();
            else if (line.startsWith('data: ')) data = line.slice(6).trim();
          }
          if (data) handleSseEvent(eventType, data);
        }
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') {
        setProbeLog((prev) => [...prev, { time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), text: '已手动停止', color: 'var(--color-text-muted)' }]);
        return;
      }
      addLog(e?.message || '探测失败', 'var(--color-error, #ef4444)');
      toast.error(e?.message || '探测失败');
    } finally {
      setProbing(false);
      probeAbortRef.current = null;
    }
  };

  const handleSave = async () => {
    if (!editor) return;
    const parsedGlobalWeight = Number(form.globalWeight);
    if (!Number.isFinite(parsedGlobalWeight) || parsedGlobalWeight <= 0) {
      toast.error('全局权重必须是大于 0 的数字');
      return;
    }
    const parsedMaxConcurrency = Number(form.maxConcurrency);
    if (!Number.isSafeInteger(parsedMaxConcurrency) || parsedMaxConcurrency < 0 || parsedMaxConcurrency > 100_000) {
      toast.error('站点最大并发必须是 0 到 100000 的整数，0 表示不限制');
      return;
    }
    const serializedCustomHeaders = serializeSiteCustomHeaders(form.customHeaders);
    if (!serializedCustomHeaders.valid) {
      toast.error(serializedCustomHeaders.error || '自定义请求头格式不正确');
      return;
    }
    const serializedApiEndpoints = serializeSiteApiEndpoints(form.apiEndpoints);
    if (!serializedApiEndpoints.valid) {
      toast.error(serializedApiEndpoints.error || 'API 请求地址格式不正确');
      return;
    }

    // Leave unchanged settings on the server, even if the catalogue is unavailable.
    let checkinPreset: string | undefined;
    if (form.checkinPreset === 'none' && form.checkinPreset !== editedSite?.checkinPreset) {
      checkinPreset = 'none';
    } else if (clearsCheckinPreset) {
      checkinPreset = 'auto';
    } else if (supportsCheckinPresets && (editor.mode === 'add' || form.checkinPreset !== (editedSite?.checkinPreset ?? 'auto'))) {
      checkinPreset = form.checkinPreset;
    }

    const payload = {
      name: form.name.trim(),
      // The server resolves API suffixes against the platform's deployment base.
      url: form.url.trim(),
      externalCheckinUrl: form.externalCheckinUrl.trim(),
      platform: form.platform.trim(),
      ...(checkinPreset !== undefined ? { checkinPreset } : {}),
      initializationPresetId: selectedInitializationPresetId,
      proxyUrl: form.proxyUrl.trim(),
      proxyId: form.proxyId ?? null,
      useSystemProxy: !!form.useSystemProxy,
      apiEndpoints: serializedApiEndpoints.apiEndpoints,
      customHeaders: serializedCustomHeaders.customHeaders,
      customHeadersOverrideRequestHeaders: !!form.customHeadersOverrideRequestHeaders,
      globalWeight: Number(parsedGlobalWeight.toFixed(3)),
      maxConcurrency: parsedMaxConcurrency,
      postRefreshProbeEnabled: probeEnabled,
      postRefreshProbeModel: probeModel.trim(),
      postRefreshProbeScope: probeScope,
      postRefreshProbeLatencyThresholdMs: Math.max(0, parseInt(probeLatencyThreshold, 10) || 0),
    };
    if (!payload.name || !payload.url) {
      toast.error('请填写站点名称和 URL');
      return;
    }

    setSaving(true);
    try {
      const action = buildSiteSaveAction(editor, payload);
      if (action.kind === 'add') {
        const created = await api.addSite(action.payload);
        toast.success(`站点 "${payload.name}" 已添加`);
        if (typeof created?.url === 'string' && created.url.trim() && created.url !== payload.url) {
          toast.info(`已自动规范化主站点 URL 为 ${created.url.trim()}`);
        }
        const createdSiteId = Number(created?.id) || 0;
        if (createdSiteId > 0) {
          const createdPlatform = typeof created?.platform === 'string' && created.platform.trim()
            ? created.platform.trim()
            : payload.platform;
          const returnedPreset = getSiteInitializationPreset(created?.initializationPresetId);
          const fallbackPreset = selectedInitializationPreset && selectedInitializationPreset.platform === createdPlatform
            ? selectedInitializationPreset
            : null;
          setCreatedSiteForChoice({
            id: createdSiteId,
            name: payload.name,
            platform: createdPlatform,
            initializationPresetId: returnedPreset?.id || fallbackPreset?.id || null,
          });
        }
      } else {
        const { url, ...updates } = action.payload;
        const updated = await api.updateSite(action.id, siteIdentityUnchanged ? updates : { ...updates, url });
        toast.success(`站点 "${payload.name}" 已更新`);
        if (!siteIdentityUnchanged && typeof updated?.url === 'string' && updated.url.trim() && updated.url !== payload.url) {
          toast.info(`已自动规范化主站点 URL 为 ${updated.url.trim()}`);
        }
      }
      closeEditor();
      await load();
    } catch (e: any) {
      toast.error(e.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const updateCustomHeaderRow = (index: number, field: 'key' | 'value', value: string) => {
    setForm((prev) => ({
      ...prev,
      customHeaders: prev.customHeaders.map((item, itemIndex) => (
        itemIndex === index
          ? { ...item, [field]: value }
          : item
      )),
    }));
  };

  const addCustomHeaderRow = () => {
    setForm((prev) => ({
      ...prev,
      customHeaders: [...prev.customHeaders, emptySiteCustomHeader()],
    }));
  };

  const removeCustomHeaderRow = (index: number) => {
    setForm((prev) => {
      const nextHeaders = prev.customHeaders.filter((_, itemIndex) => itemIndex !== index);
      return {
        ...prev,
        customHeaders: nextHeaders.length > 0 ? nextHeaders : [emptySiteCustomHeader()],
      };
    });
  };

  const updateApiEndpointRow = (index: number, patch: Partial<SiteApiEndpointField>) => {
    setForm((prev) => ({
      ...prev,
      apiEndpoints: prev.apiEndpoints.map((item, itemIndex) => (
        itemIndex === index
          ? { ...item, ...patch }
          : item
      )),
    }));
  };

  const addApiEndpointRow = () => {
    setForm((prev) => ({
      ...prev,
      apiEndpoints: [...prev.apiEndpoints, createEmptyApiEndpointRow()],
    }));
  };

  const removeApiEndpointRow = (index: number) => {
    setForm((prev) => {
      const nextEndpoints = prev.apiEndpoints.filter((_, itemIndex) => itemIndex !== index);
      return {
        ...prev,
        apiEndpoints: nextEndpoints.length > 0 ? nextEndpoints : [createEmptyApiEndpointRow()],
      };
    });
  };

  const moveApiEndpointRow = (index: number, direction: 'up' | 'down') => {
    setForm((prev) => {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= prev.apiEndpoints.length) return prev;
      const nextEndpoints = [...prev.apiEndpoints];
      const [current] = nextEndpoints.splice(index, 1);
      nextEndpoints.splice(targetIndex, 0, current);
      return {
        ...prev,
        apiEndpoints: nextEndpoints,
      };
    });
  };

  /**
   * 从站点页进入账号/API Key 连接创建流程。
   */
  const openSiteConnectionFlow = (input: {
    siteId: number;
    platform?: string | null;
    initializationPresetId?: string | null;
    choice: 'session' | 'apikey';
  }) => {
    const platform = input.platform?.toLowerCase().trim();
    const params = buildSiteConnectionSearchParams({
      siteId: input.siteId,
      initializationPresetId: input.initializationPresetId,
    });

    if (input.choice === 'session') {
      if (platform === 'codex') {
        params.set('provider', 'codex');
        navigate(`/oauth?${params.toString()}`);
        return;
      }
      navigate(`/accounts?${params.toString()}`);
      return;
    }

    params.set('segment', 'apikey');
    navigate(`/accounts?${params.toString()}`);
  };

  const handleSiteCreatedChoice = (choice: 'session' | 'apikey' | 'later') => {
    if (!createdSiteForChoice) return;

    if (choice === 'session' || choice === 'apikey') {
      openSiteConnectionFlow({
        siteId: createdSiteForChoice.id,
        platform: createdSiteForChoice.platform,
        initializationPresetId: createdSiteForChoice.initializationPresetId,
        choice,
      });
    }
    // choice === 'later': 不跳转，留在当前页面

    setCreatedSiteForChoice(null);
    closeEditor();
    load();
  };

  const handleDetect = async () => {
    const requestedUrl = form.url.trim();
    const requestedPlatform = form.platform.trim();
    const requestedCheckinPreset = form.checkinPreset;
    const requestedInitializationPresetId = selectedInitializationPresetId;
    if (!requestedUrl) {
      toast.error('请先输入 URL');
      return;
    }
    const requestedPrimarySiteUrl = analyzePrimarySiteUrl(requestedUrl, {
      preservePath: isNamedCheckinPreset(requestedCheckinPreset),
    });
    setDetecting(true);
    try {
      const result = await api.detectSite(requestedUrl);
      if (
        latestPrimarySiteUrlRef.current.trim() !== requestedUrl
        || latestPlatformRef.current.trim() !== requestedPlatform
        || latestInitializationPresetIdRef.current !== requestedInitializationPresetId
      ) {
        return;
      }
      if (result?.platform) {
        const detectedPreset = getSiteInitializationPreset(result?.initializationPresetId);
        const normalizeDetectedUrl = latestCheckinPresetRef.current === requestedCheckinPreset
          && !isNamedCheckinPreset(requestedCheckinPreset)
          && (requestedPrimarySiteUrl.action === 'auto_strip_known_api_suffix' || result.supportsCheckinPresets === true)
          && typeof result.url === 'string' && result.url.trim() && result.url.trim() !== requestedUrl;
        setForm((prev) => ({
          ...prev,
          platform: result.platform,
          url: normalizeDetectedUrl && prev.checkinPreset === requestedCheckinPreset ? result.url.trim() : prev.url,
        }));
        setSelectedInitializationPresetId((current) => {
          if (detectedPreset) return detectedPreset.id;
          const activePreset = getSiteInitializationPreset(current);
          if (activePreset && activePreset.platform !== result.platform) return null;
          return current;
        });
        if (normalizeDetectedUrl) {
          toast.info(`已自动规范化主站点 URL 为 ${result.url.trim()}`);
        }
        toast.success(
          detectedPreset
            ? `检测到平台: ${result.platform}（${detectedPreset.label}）`
            : `检测到平台: ${result.platform}`,
        );
      } else {
        toast.error(result?.error || '无法识别平台类型');
      }
    } catch (e: any) {
      toast.error(e.message || '自动检测失败');
    } finally {
      setDetecting(false);
    }
  };

  const handleDelete = async (site: SiteRow) => {
    setDeleteConfirm({ mode: 'single', siteId: site.id, siteName: site.name });
  };

  const handleToggleStatus = async (site: SiteRow) => {
    const nextStatus = site.status === 'disabled' ? 'active' : 'disabled';
    setTogglingSiteId(site.id);
    try {
      await api.updateSite(site.id, { status: nextStatus });
      toast.success(nextStatus === 'disabled' ? `站点 "${site.name}" 已禁用` : `站点 "${site.name}" 已启用`);
      await load();
    } catch (e: any) {
      toast.error(e.message || '切换站点状态失败');
    } finally {
      setTogglingSiteId(null);
    }
  };

  /**
   * 从站点列表直接进入 API Key 批量添加入口。
   */
  const handleOpenSiteApiKey = (site: SiteRow) => {
    openSiteConnectionFlow({
      siteId: site.id,
      platform: site.platform,
      initializationPresetId: detectSiteInitializationPreset(site.url, site.platform)?.id || null,
      choice: 'apikey',
    });
  };

  const handleTogglePin = async (site: SiteRow) => {
    const nextPinned = !site.isPinned;
    setPinningSiteId(site.id);
    try {
      await api.updateSite(site.id, { isPinned: nextPinned });
      toast.success(nextPinned ? `站点 "${site.name}" 已置顶` : `站点 "${site.name}" 已取消置顶`);
      await load();
    } catch (e: any) {
      toast.error(e.message || '切换置顶失败');
    } finally {
      setPinningSiteId(null);
    }
  };

  /**
   * F8 第 3 期：切换"不计入总余额"。站点级开关，影响仪表盘合计口径；
   * 保存后重新拉列表，让行内徽标与合计提示一起刷新。
   */
  const handleToggleExcludeBalance = async (site: SiteRow) => {
    const nextExclude = !site.excludeFromTotalBalance;
    setTogglingBalanceSiteId(site.id);
    try {
      await api.saveSiteBalanceCapability(site.id, { excludeFromTotalBalance: nextExclude });
      toast.success(
        nextExclude
          ? `站点 "${site.name}" 已不计入总余额`
          : `站点 "${site.name}" 已恢复计入总余额`,
      );
      await load();
    } catch (e: any) {
      toast.error(e.message || tr('切换余额合计口径失败'));
    } finally {
      setTogglingBalanceSiteId(null);
    }
  };

  /**
   * F8 第 3 期：切换"无需余额数据"。标记后该站点的余额刷新直接跳过（不打上游），
   * 余额列按"不适用"显示 —。设计文档定的是"取值留给用户手改"，这里给它一个入口。
   */
  const handleToggleBalanceCapability = async (site: SiteRow) => {
    const nextCapability = site.balanceCapability === 'none' ? 'auto' : 'none';
    setTogglingBalanceCapabilitySiteId(site.id);
    try {
      await api.saveSiteBalanceCapability(site.id, { balanceCapability: nextCapability });
      toast.success(
        nextCapability === 'none'
          ? `站点 "${site.name}" 已标记为无需余额数据`
          : `站点 "${site.name}" 已恢复余额读取`,
      );
      await load();
    } catch (e: any) {
      toast.error(e.message || tr('切换余额能力失败'));
    } finally {
      setTogglingBalanceCapabilitySiteId(null);
    }
  };

  const handleMoveCustomOrder = async (site: SiteRow, direction: 'up' | 'down') => {
    const updates = buildCustomReorderUpdates(sites, site.id, direction);
    if (updates.length === 0) return;

    setOrderingSiteId(site.id);
    try {
      await Promise.all(updates.map((update) => api.updateSite(update.id, { sortOrder: update.sortOrder })));
      await load();
    } catch (e: any) {
      toast.error(e.message || '更新排序失败');
    } finally {
      setOrderingSiteId(null);
    }
  };

  const toggleSiteSelection = (siteId: number, checked: boolean) => {
    setSelectedSiteIds((current) => (
      checked
        ? Array.from(new Set([...current, siteId]))
        : current.filter((id) => id !== siteId)
    ));
  };

  const toggleSelectAllVisible = (checked: boolean) => {
    if (!checked) {
      setSelectedSiteIds((current) => current.filter((id) => !sortedSites.some((site) => site.id === id)));
      return;
    }
    setSelectedSiteIds((current) => Array.from(new Set([...current, ...sortedSites.map((site) => site.id)])));
  };

  const toggleSiteDetails = (siteId: number) => {
    setExpandedSiteIds((current) => (
      current.includes(siteId)
        ? current.filter((id) => id !== siteId)
        : [...current, siteId]
    ));
  };

  // 服务端仍保留 enableSystemProxy / disableSystemProxy action（契约测试在案），前端不再调用；
  // 系统代理的开/关统一走"批量设置 → 勾选站点代理 → 使用系统代理 / 清除代理"。
  const runBatchAction = async (action: 'enable' | 'disable' | 'delete', skipDeleteConfirm = false) => {
    if (selectedSiteIds.length === 0) return;
    if (action === 'delete' && !skipDeleteConfirm) {
      setDeleteConfirm({ mode: 'batch', count: selectedSiteIds.length });
      return;
    }

    setBatchActionLoading(true);
    try {
      const result = await api.batchUpdateSites({
        ids: selectedSiteIds,
        action,
      });
      const successIds = Array.isArray(result?.successIds) ? result.successIds.map((id: unknown) => Number(id)) : [];
      const failedItems = Array.isArray(result?.failedItems) ? result.failedItems : [];
      if (failedItems.length > 0) {
        toast.info(`批量操作完成：成功 ${successIds.length}，失败 ${failedItems.length}`);
      } else {
        toast.success(`批量操作完成：成功 ${successIds.length}`);
      }
      setSelectedSiteIds(failedItems.map((item: any) => Number(item.id)).filter((id: number) => Number.isFinite(id) && id > 0));
      await load();
    } catch (e: any) {
      toast.error(e.message || '批量操作失败');
    } finally {
      setBatchActionLoading(false);
    }
  };

  const openBatchSettings = () => {
    setBatchSettingsForm({
      applyGlobalWeight: false,
      globalWeight: '',
      applyProxy: false,
      proxyMode: 'system',
      proxyUrl: '',
      proxyId: null,
    });
    setBatchSettingsOpen(true);
  };

  const runBatchSettings = async () => {
    if (selectedSiteIds.length === 0) return;
    if (!batchSettingsForm.applyGlobalWeight && !batchSettingsForm.applyProxy) {
      toast.info(tr('请至少选择一个批量设置项'));
      return;
    }

    const payload: Record<string, unknown> = {
      ids: selectedSiteIds,
      action: 'updateSettings',
    };

    if (batchSettingsForm.applyGlobalWeight) {
      const parsedWeight = Number(batchSettingsForm.globalWeight);
      if (!Number.isFinite(parsedWeight) || parsedWeight <= 0) {
        toast.error('批量权重必须是大于 0 的数字');
        return;
      }
      payload.globalWeight = Number(parsedWeight.toFixed(3));
    }

    // 未勾选"批量设置站点代理"即为保持现状（不下发代理字段）；勾选后四值互斥单选，
    // 映射交 proxySelection.buildBatchProxyFields（与连接页批量共用同一真源）。
    // 凡非自定义模式都清空 proxyUrl、非池模式都清空 proxyId，与"自定义>池>系统"运行优先级一致。
    if (batchSettingsForm.applyProxy) {
      if (batchSettingsForm.proxyMode === 'custom') {
        const trimmed = batchSettingsForm.proxyUrl.trim();
        if (!trimmed || !isValidSiteProxyUrl(trimmed)) {
          toast.error(tr('请填写合法的代理地址（支持 http(s)://、socks4://、socks5://）'));
          return;
        }
      } else if (batchSettingsForm.proxyMode === 'pool' && !batchSettingsForm.proxyId) {
        toast.error(tr('请选择代理池中的一个代理'));
        return;
      }
      const fields = buildBatchProxyFields(batchSettingsForm.proxyMode, {
        proxyUrl: batchSettingsForm.proxyUrl,
        proxyId: batchSettingsForm.proxyId,
      });
      payload.proxyUrl = fields.proxyUrl;
      payload.proxyId = fields.proxyId;
      payload.useSystemProxy = fields.useSystemProxy;
    }

    setBatchActionLoading(true);
    try {
      const result = await api.batchUpdateSites(payload);
      const successIds = Array.isArray(result?.successIds) ? result.successIds.map((id: unknown) => Number(id)) : [];
      const failedItems = Array.isArray(result?.failedItems) ? result.failedItems : [];
      if (failedItems.length > 0) {
        toast.info(`批量设置完成：成功 ${successIds.length}，失败 ${failedItems.length}`);
      } else {
        toast.success(`批量设置完成：成功 ${successIds.length}`);
      }
      setSelectedSiteIds(failedItems.map((item: any) => Number(item.id)).filter((id: number) => Number.isFinite(id) && id > 0));
      setBatchSettingsOpen(failedItems.length > 0);
      await load();
    } catch (e: any) {
      toast.error(e.message || '批量设置失败');
    } finally {
      setBatchActionLoading(false);
    }
  };

  const confirmDelete = async () => {
    const target = deleteConfirm;
    if (!target) return;

    setDeleteConfirm(null);
    if (target.mode === 'single' && target.siteId) {
      setDeleting(target.siteId);
      try {
        await api.deleteSite(target.siteId);
        toast.success(`站点 "${target.siteName || target.siteId}" 已删除`);
        await load();
      } catch (e: any) {
        toast.error(e.message || '删除失败');
      } finally {
        setDeleting(null);
      }
      return;
    }

    await runBatchAction('delete', true);
  };

  const handleSiteRowClick = (siteId: number, event: React.MouseEvent<HTMLTableRowElement>) => {
    if (shouldIgnoreRowSelectionClick(event.target)) return;
    const isSelected = selectedSiteIds.includes(siteId);
    toggleSiteSelection(siteId, !isSelected);
  };

  return (
    <div className="animate-fade-in">
      <div className="page-header">
        <h2 className="page-title">{tr('站点管理')}</h2>
        <div className="page-actions sites-page-actions">
          {isMobile ? (
            <>
              <button
                type="button"
                onClick={() => setShowMobileTools(true)}
                className="btn btn-ghost"
                style={{ border: '1px solid var(--color-border)' }}
              >
                排序与操作
              </button>
              <button
                type="button"
                data-testid="sites-mobile-select-all"
                onClick={() => toggleSelectAllVisible(!allVisibleSitesSelected)}
                className="btn btn-ghost"
                style={{ border: '1px solid var(--color-border)' }}
              >
                {allVisibleSitesSelected ? '取消全选' : '全选可见项'}
              </button>
            </>
          ) : (
            <div className="sites-sort-select" style={{ minWidth: 156, position: 'relative', zIndex: 20 }}>
              <ModernSelect
                size="sm"
                value={sortMode}
                onChange={(nextValue) => setSortMode(nextValue as SortMode)}
                options={[
                  { value: 'custom', label: '自定义排序' },
                  { value: 'runtime-status', label: '运行状态' },
                  { value: 'balance-desc', label: '余额高到低' },
                  { value: 'balance-asc', label: '余额低到高' },
                ]}
                placeholder="自定义排序"
              />
            </div>
          )}
          <button onClick={openAdd} className="btn btn-primary">
            {isAdding ? '取消' : '+ 添加站点'}
          </button>
        </div>
      </div>

      {/* F4：多站点跳转时，除首个之外的待办队列。常驻横幅而非 toast——
          toast 的 message 是 string 带不了按钮，且 3.2 秒后消失，
          用户关掉第一个汇率弹窗时就看不清"还剩几个"了。 */}
      {pendingRateSiteIds.length > 0 ? (
        <div
          data-testid="sites-pending-rate-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            padding: '8px 12px',
            marginBottom: 12,
            fontSize: 12,
            borderRadius: 'var(--radius-sm)',
            border: '1px solid var(--color-warning, #d97706)',
            background: 'color-mix(in srgb, var(--color-warning, #d97706) 10%, transparent)',
            color: 'var(--color-text)',
          }}
        >
          <span>{`${tr('另有')} ${pendingRateSiteIds.length} ${tr('个站点待设置充值价')}`}</span>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ border: '1px solid var(--color-border)' }}
            onClick={continuePendingRateSites}
          >
            {tr('继续处理')}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ border: '1px solid var(--color-border)' }}
            onClick={() => setPendingRateSiteIds([])}
          >
            {tr('忽略')}
          </button>
        </div>
      ) : null}

      <ResponsiveFilterPanel
        isMobile={isMobile}
        mobileOpen={showMobileTools}
        onMobileClose={() => setShowMobileTools(false)}
        mobileTitle="站点排序与操作"
        mobileContent={(
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>排序方式</div>
              <ModernSelect
                value={sortMode}
                onChange={(nextValue) => setSortMode(nextValue as SortMode)}
                options={[
                  { value: 'custom', label: '自定义排序' },
                  { value: 'runtime-status', label: '运行状态' },
                  { value: 'balance-desc', label: '余额高到低' },
                  { value: 'balance-asc', label: '余额低到高' },
                ]}
                placeholder="自定义排序"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                toggleSelectAllVisible(!allVisibleSitesSelected);
                setShowMobileTools(false);
              }}
              className="btn btn-ghost"
              style={{ border: '1px solid var(--color-border)' }}
            >
              {allVisibleSitesSelected ? '取消全选可见项' : '全选可见项'}
            </button>
          </div>
        )}
      />

      {selectedSiteIds.length > 0 && (
        <ResponsiveBatchActionBar
          isMobile={isMobile}
          info={buildBatchSelectionInfo(selectedSiteIds.length, selectedVisibleSiteIds.length, '项')}
          desktopStyle={{ marginBottom: 12 }}
          sticky
        >
          <button
            data-testid="sites-batch-settings"
            onClick={openBatchSettings}
            disabled={batchActionLoading}
            className="btn btn-ghost"
            style={{ border: '1px solid var(--color-border)' }}
          >
            {isMobile ? tr('设置') : tr('批量设置')}
          </button>
          <button onClick={() => runBatchAction('enable')} disabled={batchActionLoading} className="btn btn-ghost" style={{ border: '1px solid var(--color-border)' }}>
            {isMobile ? tr('启用') : tr('批量启用')}
          </button>
          <button onClick={() => runBatchAction('disable')} disabled={batchActionLoading} className="btn btn-ghost" style={{ border: '1px solid var(--color-border)' }}>
            {isMobile ? tr('禁用') : tr('批量禁用')}
          </button>
          <button onClick={() => runBatchAction('delete')} disabled={batchActionLoading} className="btn btn-link btn-link-danger">
            {isMobile ? tr('删除') : tr('批量删除')}
          </button>
          {selectedSiteIds.length > selectedVisibleSiteIds.length && (
            <button
              type="button"
              data-testid="sites-batch-keep-visible"
              className="btn btn-ghost"
              style={{ border: '1px solid var(--color-border)' }}
              onClick={() => setSelectedSiteIds((prev) => prev.filter((id) => sortedSites.some((site) => site.id === id)))}
            >
              {tr('只保留可见项')}
            </button>
          )}
        </ResponsiveBatchActionBar>
      )}

      <div className="info-tip" style={{ marginBottom: 12 }}>
        站点权重说明：最终站点倍率 = 站点全局权重 × 设置页中下游 API Key 的站点倍率。它会与路由策略因子（基础权重、价值分、成本、余额、使用频次）共同作用。数值越大，该站点在同优先级下越容易被选中。建议范围 0.5-3，默认 1；长期不建议超过 5。
      </div>

      <CenteredModal
        open={batchSettingsOpen}
        onClose={() => setBatchSettingsOpen(false)}
        title="批量设置站点"
        maxWidth={560}
        bodyStyle={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        footer={(
          <>
            <button className="btn btn-ghost" onClick={() => setBatchSettingsOpen(false)} disabled={batchActionLoading}>取消</button>
            <button className="btn btn-primary" onClick={() => void runBatchSettings()} disabled={batchActionLoading}>
              {batchActionLoading ? <><span className="spinner spinner-sm" style={{ borderTopColor: 'white', borderColor: 'rgba(255,255,255,0.3)' }} /> 保存中...</> : '应用到所选站点'}
            </button>
          </>
        )}
      >
        <div className="info-tip" style={{ marginBottom: 0 }}>
          本次会对已选中的 {selectedSiteIds.length} 个站点批量设置权重或站点代理。未勾选的项目不会改动。
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          <input
            type="checkbox"
            aria-label="启用批量设置权重"
            checked={batchSettingsForm.applyGlobalWeight}
            onChange={(event) => setBatchSettingsForm((prev) => ({ ...prev, applyGlobalWeight: event.target.checked }))}
            style={{ marginTop: 10 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-text-primary)', marginBottom: 6 }}>批量设置权重</div>
            <input
              style={formInputStyle}
              type="number"
              min="0.01"
              step="0.01"
              value={batchSettingsForm.globalWeight}
              onChange={(event) => setBatchSettingsForm((prev) => ({ ...prev, globalWeight: event.target.value }))}
              placeholder="站点全局权重（默认 1）"
              disabled={!batchSettingsForm.applyGlobalWeight}
            />
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          <input
            type="checkbox"
            aria-label="启用批量设置站点代理"
            checked={batchSettingsForm.applyProxy}
            onChange={(event) => setBatchSettingsForm((prev) => ({ ...prev, applyProxy: event.target.checked }))}
            style={{ marginTop: 10 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-text-primary)', marginBottom: 6 }}>{tr('批量设置站点代理')}</div>
            <div style={{ marginBottom: 8 }}>
              <ModernSelect
                data-testid="sites-batch-proxy-mode"
                value={batchSettingsForm.proxyMode}
                disabled={!batchSettingsForm.applyProxy}
                onChange={(value) => setBatchSettingsForm((prev) => ({ ...prev, proxyMode: value as BatchProxyMode }))}
                options={[
                  { value: 'system', label: tr('使用系统代理') },
                  { value: 'pool', label: tr('代理池') },
                  { value: 'custom', label: tr('自定义代理') },
                  { value: 'clear', label: tr('清除代理') },
                ]}
              />
            </div>
            {/* 地址输入框：勾选且自定义模式才可编辑；其余状态保留但禁用，切换选项不清空草稿（决策 12） */}
            <input
              style={formInputStyle}
              value={batchSettingsForm.proxyUrl}
              onChange={(event) => setBatchSettingsForm((prev) => ({ ...prev, proxyUrl: event.target.value }))}
              placeholder={tr('自定义代理地址（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080）')}
              disabled={!batchSettingsForm.applyProxy || batchSettingsForm.proxyMode !== 'custom'}
            />
            {/* 池选择：勾选且池模式才可编辑；草稿跨模式切换保留不清空，与地址框同策略 */}
            <div style={{ marginTop: 8 }}>
              <ModernSelect
                data-testid="sites-batch-proxy-pool"
                value={batchSettingsForm.proxyId ? String(batchSettingsForm.proxyId) : ''}
                disabled={!batchSettingsForm.applyProxy || batchSettingsForm.proxyMode !== 'pool'}
                onChange={(value) => setBatchSettingsForm((prev) => ({ ...prev, proxyId: value ? Number(value) : null }))}
                options={[
                  { value: '', label: proxyPool.length > 0 ? tr('请选择代理') : tr('代理池为空，请先到设置页维护') },
                  ...proxyPool.map((entry) => ({
                    value: String(entry.id),
                    label: proxyPoolOptionLabel(entry),
                  })),
                ]}
              />
            </div>
            <div style={{ marginTop: 6, fontSize: 12, color: 'var(--color-text-muted)' }}>
              {tr('未勾选"批量设置站点代理"则保持各站点现状；四种模式互斥；"清除代理"会同时清空自定义地址、池引用与系统代理开关。')}
            </div>
          </div>
        </div>
      </CenteredModal>

      <DeleteConfirmModal
        open={Boolean(deleteConfirm)}
        onClose={() => setDeleteConfirm(null)}
        onConfirm={confirmDelete}
        title="确认删除站点"
        confirmText="确认删除"
        loading={batchActionLoading || (deleteConfirm?.mode === 'single' && deleting === deleteConfirm?.siteId)}
        description={deleteConfirm?.mode === 'single'
          ? <>确定要删除站点 <strong>{deleteConfirm.siteName || `#${deleteConfirm.siteId}`}</strong> 吗？</>
          : <>确定要删除选中的 <strong>{deleteConfirm?.count || 0}</strong> 个站点吗？</>}
      />

      {createdSiteForChoice && (
        <SiteCreatedModal
          siteName={createdSiteForChoice.name}
          initializationPresetId={createdSiteForChoice.initializationPresetId}
          initialSegment={
            getSiteInitializationPreset(createdSiteForChoice.initializationPresetId)?.initialSegment
            || resolveInitialConnectionSegment(createdSiteForChoice.platform)
          }
          sessionLabel={resolveSiteCreatedSessionLabel(createdSiteForChoice.platform)}
          onChoice={handleSiteCreatedChoice}
          onClose={() => {
            setCreatedSiteForChoice(null);
            closeEditor();
            load();
          }}
        />
      )}

      {activeEditor && (
        <CenteredModal
          open={Boolean(editor)}
          onClose={closeEditor}
          title={(
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              {isEditing ? '编辑站点' : '添加站点'}
            </div>
          )}
          maxWidth={920}
          bodyStyle={{
            maxHeight: isMobile ? '78vh' : '72vh',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
          footer={(
            <>
              <button onClick={closeEditor} className="btn btn-ghost" style={{ border: '1px solid var(--color-border)' }}>
                取消
              </button>
              <button
                onClick={handleSave}
                disabled={saving || !form.name.trim() || !form.url.trim()}
                className="btn btn-primary"
              >
                {saving ? <><span className="spinner spinner-sm" style={{ borderTopColor: 'white', borderColor: 'rgba(255,255,255,0.3)' }} /> 保存中...</> : (isEditing ? '保存修改' : '保存站点')}
              </button>
            </>
          )}
        >
          <ResponsiveFormGrid>
            <input
              placeholder="站点名称"
              value={form.name}
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
              style={formInputStyle}
            />
            <div style={{ display: 'flex', gap: 8, flexDirection: isMobile ? 'column' : 'row' }}>
              <input
                data-testid="site-primary-url-input"
                placeholder="准确主站点 URL（面板/登录/签到地址，如 https://nih.cc）"
                value={form.url}
                onChange={(e) => setForm((prev) => ({ ...prev, url: e.target.value }))}
                onBlur={() => {
                  if (form.url.trim() && !form.platform.trim()) {
                    handleDetect();
                  }
                }}
                style={{ ...formInputStyle, flex: 1 }}
              />
              <button
                onClick={handleDetect}
                disabled={detecting || !form.url.trim()}
                className="btn btn-ghost"
                style={{ padding: '10px 14px', minWidth: 96, border: '1px solid var(--color-border)' }}
              >
                {detecting ? <><span className="spinner spinner-sm" /> 检测中</> : '自动检测'}
              </button>
            </div>
            <div
              style={{
                border: `1px solid ${form.platform.trim() ? 'color-mix(in srgb, var(--color-primary) 28%, var(--color-border))' : 'var(--color-border)'}`,
                borderRadius: 'var(--radius-sm)',
                background: 'var(--color-bg)',
                boxShadow: form.platform.trim() ? '0 0 0 2px color-mix(in srgb, var(--color-primary) 10%, transparent)' : 'none',
                transition: 'border-color 0.2s ease, box-shadow 0.2s ease',
              }}
            >
              <ModernSelect
                data-testid="site-platform-select"
                value={platformSelectValue}
                onChange={(value) => {
                  if (value.startsWith('preset:')) {
                    const preset = getSiteInitializationPreset(value.slice('preset:'.length));
                    if (!preset) return;
                    setSelectedInitializationPresetId(preset.id);
                    setForm((prev) => {
                      const currentUrl = prev.url.trim();
                      const shouldFillDefaultUrl = !currentUrl
                        || (activeInitializationPreset?.defaultUrl && currentUrl === activeInitializationPreset.defaultUrl);
                      return {
                        ...prev,
                        platform: preset.platform,
                        url: shouldFillDefaultUrl && preset.defaultUrl ? preset.defaultUrl : prev.url,
                      };
                    });
                    return;
                  }
                  setForm((prev) => ({ ...prev, platform: value }));
                  setSelectedInitializationPresetId(null);
                }}
                options={platformOptions}
                placeholder="平台类型（可自动检测）"
              />
            </div>
            <input
              placeholder="外部签到/福利站点 URL（可选）"
              value={form.externalCheckinUrl}
              onChange={(e) => setForm((prev) => ({ ...prev, externalCheckinUrl: e.target.value }))}
              style={formInputStyle}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input
                placeholder="站点全局权重（默认 1）"
                value={form.globalWeight}
                onChange={(e) => setForm((prev) => ({ ...prev, globalWeight: e.target.value }))}
                style={formInputStyle}
              />
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
                越大越容易被路由选中。建议 0.5-3，默认 1。
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input
                type="number"
                min={0}
                max={100000}
                step={1}
                placeholder="站点最大并发（0-100000，0 表示不限制）"
                value={form.maxConcurrency}
                onChange={(e) => setForm((prev) => ({ ...prev, maxConcurrency: e.target.value }))}
                style={formInputStyle}
              />
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
                同一站点的请求会共享该上限，超过后按并发等待时间排队。
              </div>
            </div>
          </ResponsiveFormGrid>
          {supportsCheckinPresets ? (
            <div style={{ display: 'grid', gap: 6 }}>
              <label htmlFor="site-checkin-preset" style={{ fontSize: 13, fontWeight: 600 }}>
                签到预设
              </label>
              <ModernSelect
                id="site-checkin-preset"
                aria-label="签到预设"
                aria-describedby="site-checkin-preset-help"
                value={form.checkinPreset}
                onChange={(checkinPreset) => setForm((prev) => ({ ...prev, checkinPreset }))}
                options={[
                  { value: 'auto', label: '自动检测' },
                  { value: 'none', label: '不签到' },
                  ...checkinPresets.map(({ id, label, automationMode, rewardKind }) => ({
                    value: id,
                    label,
                    description: `${CHECKIN_AUTOMATION_MODE_LABELS.get(automationMode) ?? '未知模式'} · ${CHECKIN_REWARD_KIND_LABELS.get(rewardKind) ?? rewardKind}`,
                  })),
                  ...(hasNamedCheckinPreset && !checkinPresets.some(({ id }) => id === form.checkinPreset)
                    ? [{ value: form.checkinPreset, label: `${form.checkinPreset}（当前值）`, disabled: true }] : []),
                ]}
              />
              <div id="site-checkin-preset-help" style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
                自动检测仅查询已验证的签到状态接口；手动选择的预设优先于检测结果。
                {checkinCatalogue.status !== 'ready' && (
                  <div role="status">
                    {checkinCatalogue.status === 'loading' ? '正在加载签到预设…' : '签到预设加载失败。重新打开表单可重试。'}
                  </div>
                )}
              </div>
              {editedSite && (
                <CheckinDetectionPanel
                  key={`${editedSite.id}:${editedSite.url}:${editedSite.platform}`}
                  siteId={editedSite.id}
                  detection={editedSite.checkinDetection}
                  presets={checkinPresets}
                  disabled={!siteIdentityUnchanged || editedSite.status === 'disabled'}
                  onDetected={(checkinDetection) => setSites((rows) => rows.map((row) => row.id === editedSite.id && row.url === editedSite.url && row.platform === editedSite.platform && row.status === editedSite.status
                    ? { ...row, checkinDetection } : row))}
                />
              )}
            </div>
          ) : clearsCheckinPreset ? (
            <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
              保存为其他平台后，将清除所选的签到预设。
            </div>
          ) : null}
          {activeInitializationPreset && (
            <div className="alert alert-info animate-scale-in">
              <div className="alert-title">已应用官方预设 · {activeInitializationPreset.label}</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
                <div>{activeInitializationPreset.description}</div>
                {form.url.trim() === activeInitializationPreset.defaultUrl && (
                  <div>当前已自动填入官方地址；如需走自建网关，也可以直接改 URL。</div>
                )}
                <div>推荐模型：{activeInitializationPreset.recommendedModels.join(' / ')}</div>
              </div>
            </div>
          )}
          <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
            请填写准确的主站点 URL。这里填写主站点/面板/登录地址，用于登录、签到、面板接口和系统访问令牌管理；不要把 OpenAI/Gemini 请求路径直接填到主站点 URL；如果 API 请求地址和主站点不同，请在下面的 API 请求地址池里填写。
          </div>
          {!siteIdentityUnchanged && !(hasVersionPath && supportsCheckinPresets && hasNamedCheckinPreset)
            && primarySiteUrlAnalysis.action === 'auto_strip_known_api_suffix' ? (
            <div className="alert alert-info animate-scale-in">
              <div className="alert-title">检测到常见 API 路径后缀</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
                {supportsCheckinPresets && hasVersionPath ? (
                  <> 保存时会移除未验证的 API 版本后缀。如果这是实际的部署路径，平台检测或选择具体的签到预设可保留此前缀。</>
                ) : '保存时会移除 API 路径后缀。'}
                请将 API 请求地址填到下方的 API 请求地址池。
              </div>
            </div>
          ) : null}
          {primarySiteUrlAnalysis.action === 'preserve_api_path' && primarySiteUrlAnalysis.persistedUrl ? (
            <div className="alert alert-warning animate-scale-in">
              <div className="alert-title">请确认主站点 URL</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
                当前 URL 含 /api 路径。请确认这就是准确的主站点 URL；如果这是 API 请求地址，请填到下方的 API 请求地址池。
              </div>
            </div>
          ) : null}
          {primarySiteUrlAnalysis.action === 'preserve_unknown_path' && primarySiteUrlAnalysis.persistedUrl ? (
            <div className="alert alert-warning animate-scale-in">
              <div className="alert-title">请确认主站点 URL</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
                当前 URL 含额外路径。请确认这就是准确的主站点 URL；如果这是 API 请求地址，请填到下方的 API 请求地址池。
              </div>
            </div>
          ) : null}
          {/* S6 / T8.10：计费参数（一-5）。放在「API 请求地址池」之前 ——
              汇率与标尺决定这个站点实际花多少钱，属于首要信息，不该排在弹窗末尾。 */}
          {billingProfileSection}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: 12,
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-sm)',
              background: 'color-mix(in srgb, var(--color-bg-card) 82%, transparent)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                API 请求地址池
              </div>
              <button
                type="button"
                onClick={addApiEndpointRow}
                className="btn btn-ghost"
                style={{ border: '1px solid var(--color-border)' }}
              >
                + 添加 API 地址
              </button>
            </div>
            <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
              这里只用于 `/v1/*`、模型发现和 API Key 验证。不填时默认跟随主站点 URL；多条地址会按列表顺序参与轮询，禁用的地址不会参与调度。兼容以下三种模式。
              <br />
              默认：/v1/*，系统自动拼接接口路径。
              <br />
              后缀：/v1#，只拼接口后缀，兼容非标准请求地址。
              <br />
              完整：/v1/chat/completions$，只请求该完整地址，不轮询其他接口。
            </div>
            {form.apiEndpoints.map((endpoint, index) => (
              <div
                key={endpoint.draftId || `site-api-endpoint-draft-${index}`}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: 10,
                  border: '1px solid var(--color-border-light)',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--color-bg)',
                }}
              >
                <div style={{ display: 'flex', gap: 8, flexDirection: isMobile ? 'column' : 'row', alignItems: isMobile ? 'stretch' : 'center' }}>
                  <input
                    placeholder="API 请求地址（如 https://api.nih.cc）"
                    value={endpoint.url}
                    onChange={(e) => updateApiEndpointRow(index, { url: e.target.value })}
                    style={{ ...formInputStyle, flex: 1, fontFamily: 'var(--font-mono)' }}
                  />
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                    <input
                      type="checkbox"
                      checked={endpoint.enabled !== false}
                      onChange={(e) => updateApiEndpointRow(index, { enabled: e.target.checked })}
                    />
                    启用
                  </label>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11, color: 'var(--color-text-muted)' }}>
                    <span>顺序 #{index + 1}</span>
                    {endpoint.cooldownUntil ? <span>冷却至 {formatDateTimeLocal(endpoint.cooldownUntil)}</span> : null}
                    {endpoint.lastFailureReason ? <span>最近失败: {endpoint.lastFailureReason}</span> : null}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => moveApiEndpointRow(index, 'up')}
                      disabled={index === 0}
                      className="btn btn-link"
                    >
                      上移
                    </button>
                    <button
                      type="button"
                      onClick={() => moveApiEndpointRow(index, 'down')}
                      disabled={index >= form.apiEndpoints.length - 1}
                      className="btn btn-link"
                    >
                      下移
                    </button>
                    <button
                      type="button"
                      onClick={() => removeApiEndpointRow(index)}
                      className="btn btn-link btn-link-danger"
                    >
                      删除
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: 12,
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-sm)',
              background: 'color-mix(in srgb, var(--color-bg-card) 82%, transparent)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                站点自定义请求头
              </div>
              <button
                type="button"
                onClick={addCustomHeaderRow}
                className="btn btn-ghost"
                style={{ border: '1px solid var(--color-border)' }}
              >
                + 添加请求头
              </button>
            </div>
            {form.customHeaders.map((header, index) => (
              <div
                key={`custom-header-${index}`}
                style={{
                  display: 'flex',
                  gap: 8,
                  flexDirection: isMobile ? 'column' : 'row',
                  alignItems: isMobile ? 'stretch' : 'center',
                }}
              >
                <input
                  placeholder="Header 名称"
                  value={header.key}
                  onChange={(e) => updateCustomHeaderRow(index, 'key', e.target.value)}
                  style={{ ...formInputStyle, flex: 1, fontFamily: 'var(--font-mono)' }}
                />
                <input
                  placeholder="Header 值"
                  value={header.value}
                  onChange={(e) => updateCustomHeaderRow(index, 'value', e.target.value)}
                  style={{ ...formInputStyle, flex: 1, fontFamily: 'var(--font-mono)' }}
                />
                <button
                  type="button"
                  onClick={() => removeCustomHeaderRow(index)}
                  className="btn btn-link btn-link-danger"
                  style={isMobile ? { alignSelf: 'flex-end' } : undefined}
                >
                  删除
                </button>
              </div>
            ))}
            <label style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              padding: '10px 12px',
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--color-bg)',
              color: 'var(--color-text-primary)',
              fontSize: 13,
            }}>
              <input
                type="checkbox"
                checked={form.customHeadersOverrideRequestHeaders}
                onChange={(e) => setForm((prev) => ({
                  ...prev,
                  customHeadersOverrideRequestHeaders: e.target.checked,
                }))}
                style={{ marginTop: 2 }}
              />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>允许站点自定义请求头覆盖同名出站请求头</span>
                <span style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                  {form.customHeadersOverrideRequestHeaders
                    ? '站点自定义请求头将覆盖同名出站请求头，适合强制覆盖 User-Agent、Version 等客户端特征。'
                    : '关闭时请求本身显式传入的请求头优先级更高。'}
                </span>
              </span>
            </label>
            <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
              按 key/value 逐条填写。整行留空会自动忽略；同名请求头不允许重复。
            </div>
            {isEditing && (
              <div style={{ marginTop: 16, padding: '14px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', background: 'var(--color-bg)' }}>
                <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>禁用模型管理</div>
                <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 10 }}>
                  在此站点禁用指定模型后，路由重建时将不为该站点的这些模型创建通道。勾选表示禁用该模型。
                </div>
                {disabledModelsLoading ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--color-text-muted)' }}>
                    <span className="spinner spinner-sm" /> 加载中...
                  </div>
                ) : (
                  <>
                    {/* Search and brand group controls */}
                    {brandGroups.length > 0 ? (
                      <div style={{ marginBottom: 10 }}>
                        <input
                          placeholder="搜索模型名称..."
                          value={disabledModelSearch}
                          onChange={(e) => setDisabledModelSearch(e.target.value)}
                          style={{
                            width: '100%', padding: '6px 10px', border: '1px solid var(--color-border)',
                            borderRadius: 'var(--radius-sm)', fontSize: 12,
                            background: 'var(--color-bg)', color: 'var(--color-text-primary)', marginBottom: 8,
                          }}
                        />
                        {/* Brand group quick actions */}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 8 }}>
                          <span style={{ fontSize: 11, color: 'var(--color-text-muted)', lineHeight: '24px' }}>按品牌全选：</span>
                          {brandGroups.map(([brandName, models]) => {
                            const allDisabled = models.every((m) => disabledModelSet.has(m));
                            return (
                              <button
                                key={brandName}
                                type="button"
                                onClick={() => {
                                  if (allDisabled) {
                                    const removeSet = new Set(models);
                                    setDisabledModels((prev) => prev.filter((m) => !removeSet.has(m)));
                                  } else {
                                    setDisabledModels((prev) => Array.from(new Set([...prev, ...models])));
                                  }
                                }}
                                className={`badge ${allDisabled ? 'badge-warning' : 'badge-muted'}`}
                                style={{ fontSize: 10, cursor: 'pointer', border: 'none', padding: '3px 8px' }}
                                data-tooltip={allDisabled ? `取消禁用全部 ${brandName} 模型 (${models.length})` : `禁用全部 ${brandName} 模型 (${models.length})`}
                              >
                                {brandName} ({models.length})
                              </button>
                            );
                          })}
                        </div>
                        {/* Checkbox list */}
                        <div style={{ maxHeight: 280, overflowY: 'auto', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', padding: '4px 0' }}>
                          {filteredBrandGroups.length === 0 ? (
                            <div style={{ padding: '8px 12px', fontSize: 12, color: 'var(--color-text-muted)' }}>无匹配模型</div>
                          ) : filteredBrandGroups.map(([brandName, models]) => (
                            <div key={brandName}>
                              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)', padding: '4px 12px', background: 'var(--color-bg)', borderBottom: '1px solid var(--color-border-light)' }}>
                                {brandName} ({models.length})
                              </div>
                              {models.map((model) => {
                                const isDisabled = disabledModelSet.has(model);
                                return (
                                  <label
                                    key={model}
                                    style={{
                                      display: 'flex', alignItems: 'center', gap: 8, padding: '3px 12px',
                                      fontSize: 12, cursor: 'pointer', lineHeight: 1.6,
                                      background: isDisabled ? 'color-mix(in srgb, var(--color-warning) 8%, transparent)' : 'transparent',
                                    }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isDisabled}
                                      onChange={(e) => {
                                        if (e.target.checked) {
                                          setDisabledModels((prev) => Array.from(new Set([...prev, model])));
                                        } else {
                                          setDisabledModels((prev) => prev.filter((m) => m !== model));
                                        }
                                      }}
                                    />
                                    <span style={{ color: isDisabled ? 'var(--color-warning)' : 'var(--color-text-primary)' }}>
                                      {model}
                                    </span>
                                  </label>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 10 }}>
                        暂无已发现模型，仍可手动添加需要屏蔽的模型名。
                      </div>
                    )}

                    <div style={{ display: 'flex', gap: 8, marginTop: 10, marginBottom: 10 }}>
                      <input
                        placeholder="输入模型名称，如 gpt-4o"
                        value={disabledModelInput}
                        onChange={(e) => setDisabledModelInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddDisabledModel();
                          }
                        }}
                        style={{
                          flex: 1, padding: '8px 12px', border: '1px solid var(--color-border)',
                          borderRadius: 'var(--radius-sm)', fontSize: 12,
                          background: 'var(--color-bg)', color: 'var(--color-text-primary)',
                        }}
                      />
                      <button
                        onClick={handleAddDisabledModel}
                        className="btn btn-ghost"
                        style={{ padding: '8px 14px', fontSize: 12, border: '1px solid var(--color-border)' }}
                      >
                        添加模型
                      </button>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
                      <button
                        onClick={handleSaveDisabledModels}
                        disabled={disabledModelsSaving}
                        className="btn btn-primary"
                        style={{ fontSize: 12, padding: '6px 16px' }}
                      >
                        {disabledModelsSaving ? <><span className="spinner spinner-sm" style={{ borderTopColor: 'white', borderColor: 'rgba(255,255,255,0.3)' }} /> 保存中...</> : '保存禁用列表'}
                      </button>
                      <span style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
                        已禁用 {disabledModels.length} 个模型
                      </span>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {isEditing && (
            <div style={{ marginTop: 16, padding: '14px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', background: 'var(--color-bg)' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>刷新后自动测试请求</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 10 }}>
                开启后，每次自动获取模型列表成功后，会对指定模型发送一次真实测试请求。若判定不可用，自动加入站点禁用列表并重建路由。
              </div>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 10, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={probeEnabled}
                  onChange={(e) => setProbeEnabled(e.target.checked)}
                  style={{ width: 15, height: 15, marginTop: 2, flexShrink: 0 }}
                />
                <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>开启刷新后自动探测</span>
              </label>
              <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap', opacity: probeEnabled ? 1 : 0.5 }}>
                {([['single', '指定模型'] , ['all', '全部模型']] as const).map(([val, label]) => (
                  <label
                    key={val}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6,
                      cursor: probeEnabled ? 'pointer' : 'default',
                      padding: '5px 12px', borderRadius: 'var(--radius-sm)', fontSize: 12,
                      border: `1px solid ${probeScope === val ? 'var(--color-primary)' : 'var(--color-border-light)'}`,
                      background: probeScope === val ? 'color-mix(in srgb, var(--color-primary) 8%, transparent)' : 'transparent',
                      userSelect: 'none',
                    }}
                  >
                    <input
                      type="radio"
                      name="siteProbeScope"
                      value={val}
                      checked={probeScope === val}
                      onChange={() => setProbeScope(val)}
                      disabled={!probeEnabled}
                      style={{ accentColor: 'var(--color-primary)', width: 13, height: 13 }}
                    />
                    {label}
                  </label>
                ))}
              </div>
              {probeScope === 'single' && (
                <input
                  type="text"
                  placeholder="探测模型名（留空则自动取第一个发现的模型）"
                  value={probeModel}
                  onChange={(e) => setProbeModel(e.target.value)}
                  disabled={!probeEnabled}
                  style={{
                    width: '100%', padding: '6px 10px', border: '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-sm)', fontSize: 12,
                    background: 'var(--color-bg)', color: 'var(--color-text-primary)',
                    marginBottom: 10, opacity: probeEnabled ? 1 : 0.5,
                    fontFamily: 'var(--font-mono)',
                  }}
                />
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <span style={{ fontSize: 12, color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>延迟阈值</span>
                <input
                  type="number"
                  min="0"
                  step="500"
                  placeholder="0"
                  value={probeLatencyThreshold}
                  onChange={(e) => setProbeLatencyThreshold(e.target.value)}
                  style={{
                    width: 90, padding: '5px 8px', border: '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-sm)', fontSize: 12,
                    background: 'var(--color-bg)', color: 'var(--color-text-primary)',
                  }}
                />
                <span style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>ms（响应超过该时间则自动禁用，0=不限）</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button
                  onClick={() => void handleSaveProbeSettings()}
                  disabled={probeSaving || probing}
                  className="btn btn-ghost"
                  style={{ fontSize: 12, padding: '6px 16px', border: '1px solid var(--color-border)' }}
                >
                  {probeSaving ? <><span className="spinner spinner-sm" /> 保存中...</> : '保存探测设置'}
                </button>
                <button
                  onClick={() => void handleProbeNow()}
                  disabled={probing || probeSaving}
                  className="btn btn-primary"
                  style={{ fontSize: 12, padding: '6px 16px' }}
                >
                  {probing ? <><span className="spinner spinner-sm" style={{ borderTopColor: 'white', borderColor: 'rgba(255,255,255,0.3)' }} /> 探测中...</> : '立即探测'}
                </button>
                {probing && (
                  <button
                    onClick={() => { probeAbortRef.current?.abort(); }}
                    className="btn btn-ghost"
                    style={{ fontSize: 12, padding: '6px 16px', border: '1px solid var(--color-error, #ef4444)', color: 'var(--color-error, #ef4444)' }}
                  >
                    停止
                  </button>
                )}
                <span style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
                  {probeEnabled ? '实际探测超时复用「批量测活超时」设置' : '当前已关闭'}
                </span>
              </div>
              {probeLog.length > 0 && (
                <div style={{
                  marginTop: 10, padding: '8px 10px',
                  background: 'var(--color-bg)', border: '1px solid var(--color-border-light)',
                  borderRadius: 'var(--radius-sm)', fontSize: 11,
                  fontFamily: 'var(--font-mono)', maxHeight: 200, overflowY: 'auto',
                  lineHeight: 1.8,
                }}>
                  {probeLog.map((entry, i) => (
                    <div key={i} style={{ color: entry.color || 'var(--color-text-secondary)' }}>
                      <span style={{ color: 'var(--color-text-muted)', marginRight: 8 }}>{entry.time}</span>
                      {entry.text}
                    </div>
                  ))}
                  <div ref={probeLogEndRef} />
                </div>
              )}
              {probeCompleted && brandGroups.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--color-text-secondary)' }}>
                    探测后模型状态
                    <span style={{ fontWeight: 400, marginLeft: 6, color: 'var(--color-text-muted)' }}>
                      — 可用 {availableModels.filter((m) => !disabledModelSet.has(m)).length} 个，已禁用 {disabledModels.length} 个
                    </span>
                  </div>
                  <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', padding: '4px 0' }}>
                    {brandGroups.map(([brandName, models]) => (
                      <div key={brandName}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)', padding: '4px 12px', background: 'var(--color-bg)', borderBottom: '1px solid var(--color-border-light)' }}>
                          {brandName} ({models.length})
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '6px 12px' }}>
                          {models.map((model) => {
                            const isDisabled = disabledModelSet.has(model);
                            return (
                              <span
                                key={model}
                                style={{
                                  fontSize: 11, padding: '2px 7px', borderRadius: 10,
                                  fontFamily: 'var(--font-mono)',
                                  background: isDisabled
                                    ? 'color-mix(in srgb, var(--color-error, #ef4444) 12%, transparent)'
                                    : 'color-mix(in srgb, var(--color-success, #22c55e) 12%, transparent)',
                                  color: isDisabled ? 'var(--color-error, #ef4444)' : 'var(--color-success, #22c55e)',
                                  border: `1px solid ${isDisabled ? 'color-mix(in srgb, var(--color-error, #ef4444) 30%, transparent)' : 'color-mix(in srgb, var(--color-success, #22c55e) 30%, transparent)'}`,
                                }}
                              >
                                {model}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 代理设置独立成组：三格（自定义/池/系统勾选）+ 当前生效一行 */}
          <div ref={proxySectionRef} data-focus-field="site-proxy" style={{ marginTop: 4 }}>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                padding: 12,
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-sm)',
                background: 'color-mix(in srgb, var(--color-surface) 82%, transparent)',
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 600 }}>{tr('代理设置')}</div>
              <div style={{ display: 'grid', gap: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--color-text-primary)' }}>
                  <input
                    type="checkbox"
                    checked={form.useSystemProxy}
                    onChange={(e) => setForm((prev) => ({ ...prev, useSystemProxy: e.target.checked }))}
                  />
                  {tr('使用系统代理')}
                </label>
                <ModernSelect
                  data-testid="site-edit-proxy-pool"
                  value={form.proxyId ? String(form.proxyId) : ''}
                  onChange={(value) => setForm((prev) => ({ ...prev, proxyId: value ? Number(value) : null }))}
                  options={[
                    { value: '', label: proxyPool.length > 0 ? tr('代理池（不选）') : tr('代理池为空，请先到设置页维护') },
                    ...proxyPool.map((entry) => ({
                      value: String(entry.id),
                      label: proxyPoolOptionLabel(entry),
                    })),
                  ]}
                />
                <input
                  placeholder={tr('自定义代理地址（可选，如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080）')}
                  value={form.proxyUrl}
                  onChange={(e) => setForm((prev) => ({ ...prev, proxyUrl: e.target.value }))}
                  style={{ ...formInputStyle, fontFamily: 'var(--font-mono)' }}
                />
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
                {tr('三格可共存；生效顺序：自定义地址 > 代理池 > 系统代理勾选，全部为空则直连。当前生效')}：{describeEffectiveProxy(form, proxyPool)}
              </div>
            </div>
          </div>
        </CenteredModal>
      )}

      <div className="card" style={{ overflowX: 'auto' }}>
        {sites.length > 0 ? (
          isMobile ? (
            <div className="mobile-card-list">
              {sortedSites.map((site) => {
                const isExpanded = expandedSiteIds.includes(site.id);
                return (
                  <MobileCard
                    key={site.id}
                    title={(
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span>{site.name || '-'}</span>
                        {site.url ? (
                          <a
                            href={site.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="sites-url-link"
                            style={{
                              fontSize: 12,
                              fontFamily: 'var(--font-mono)',
                              color: 'var(--color-primary)',
                              textDecoration: 'underline',
                              wordBreak: 'break-all',
                            }}
                          >
                            {site.url}
                          </a>
                        ) : null}
                      </div>
                    )}
                    headerActions={(
                      <input
                        type="checkbox"
                        aria-label={`选择站点 ${site.name || site.id}`}
                        checked={selectedSiteIds.includes(site.id)}
                        onChange={(event) => toggleSiteSelection(site.id, event.target.checked)}
                      />
                    )}
                    footerActions={(
                      <>
                        <button
                          type="button"
                          onClick={() => toggleSiteDetails(site.id)}
                          className="btn btn-link"
                        >
                          {isExpanded ? '收起' : '详情'}
                        </button>
                        <button
                          onClick={() => handleOpenSiteApiKey(site)}
                          className="btn btn-link btn-link-primary"
                        >
                          添加 Key
                        </button>
                        <button
                          onClick={() => openEdit(site)}
                          className="btn btn-link btn-link-primary"
                        >
                          编辑
                        </button>
                        <button
                          onClick={() => handleToggleStatus(site)}
                          disabled={togglingSiteId === site.id}
                          className={`btn btn-link ${site.status === 'disabled' ? 'btn-link-primary' : 'btn-link-warning'}`}
                        >
                          {togglingSiteId === site.id ? <span className="spinner spinner-sm" /> : (site.status === 'disabled' ? '启用' : '禁用')}
                        </button>
                      </>
                    )}
                  >
                    <MobileField
                      label="状态"
                      value={(
                        <span className={`badge ${site.status === 'disabled' ? 'badge-muted' : 'badge-success'}`} style={{ fontSize: 11 }}>
                          {site.status === 'disabled' ? '禁用' : '启用'}
                        </span>
                      )}
                    />
                    <MobileField
                      label="平台"
                      value={(
                        <span className={`badge ${platformColors[site.platform || ''] || 'badge-muted'}`} style={{ fontSize: 11 }}>
                          {site.platform || '-'}
                        </span>
                      )}
                    />
                    <MobileField
                      label="余额"
                      value={(
                        <SiteBalanceDisplay
                          siteId={site.id}
                          rowRate={site.billingProfile?.cnyPerUsd}
                          billingProfile={site.billingProfile}
                          balance={site.totalBalance}
                          balanceAvailability={site.balanceAvailability}
                          balanceAvailabilityReason={site.balanceAvailabilityReason}
                          balanceUnlimitedQuota={site.balanceUnlimitedQuota}
                          summary={site.subscriptionSummary}
                          align="end"
                        />
                      )}
                    />
                    {/* S6 / T8.9：移动端同样给出汇率状态，与桌面表格保持一致口径。 */}
                    <MobileField
                      label="汇率"
                      value={(() => {
                        // F8 第 3 期：站点被标记为"没有余额接口"时，汇率徽标旁补一枚说明，
                        // 否则用户看到余额列永远是 —，会误以为汇率没生效。
                        const noBalanceCapability = site.balanceCapability === 'none' ? (
                          <span
                            className="badge badge-muted"
                            style={{ fontSize: 11, marginLeft: 6 }}
                            title={tr('该站点无需余额数据')}
                          >
                            {tr('无需余额数据')}
                          </span>
                        ) : null;
                        const rate = Number(site.billingProfile?.cnyPerUsd);
                        if (Number.isFinite(rate) && rate > 0) {
                          // F7：与桌面表格一致，已知汇率也可点，直达汇率输入框。
                          const source = String(site.billingProfile?.rateSource || '');
                          return (
                            <>
                              <button
                                type="button"
                                className={`badge ${source === 'manual' ? 'badge-info' : 'badge-success'} billing-rate-badge`}
                                style={{ fontSize: 11, cursor: 'pointer' }}
                                title={`${source === 'manual' ? tr('用户手动维护') : tr('自动探测')}；${tr('点击修改充值价')}`}
                                onClick={() => navigate(buildSiteFocusPath(site.id, { editField: 'cnyRate' }))}
                              >
                                {`¥${rate}${source === 'manual' ? ` · ${tr('手动')}` : ` · ${tr('自动')}`}`}
                              </button>
                              {noBalanceCapability}
                            </>
                          );
                        }
                        // F4：移动端同样可点击直达汇率输入框，与桌面表格保持一致口径。
                        return (
                          <>
                            <button
                              type="button"
                              className="badge badge-warning billing-rate-badge"
                              style={{ fontSize: 11, cursor: 'pointer' }}
                              title={tr('未探测到充值价，该站点不计入人民币合计；点击直接填写充值价')}
                              onClick={() => navigate(buildSiteFocusPath(site.id, { editField: 'cnyRate' }))}
                            >
                              {tr('充值价未知')}
                            </button>
                            {noBalanceCapability}
                          </>
                        );
                      })()}
                    />
                    <MobileField label="权重" value={(site.globalWeight || 1).toFixed(2)} />
                    <MobileField
                      label="最大并发"
                      value={site.maxConcurrency && site.maxConcurrency > 0 ? String(site.maxConcurrency) : '不限制'}
                    />
                    {isExpanded ? (
                      <div className="mobile-card-extra">
                        <MobileField
                          label="主站点 URL"
                          stacked
                          value={site.url ? (
                            <a
                              href={site.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="sites-url-link"
                              style={{
                                fontSize: 12,
                                fontFamily: 'var(--font-mono)',
                                color: 'var(--color-primary)',
                                textDecoration: 'underline',
                                wordBreak: 'break-all',
                              }}
                            >
                              {site.url}
                            </a>
                          ) : '-'}
                        />
                        <MobileField
                          label="API 请求地址"
                          stacked
                          value={(
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <span>{buildSiteApiEndpointSummary(site)}</span>
                              {getConfiguredSiteApiEndpoints(site).map((endpoint, endpointIndex) => (
                                <span
                                  key={`mobile-site-endpoint-${site.id}-${endpoint.id ?? endpointIndex}`}
                                  style={{
                                    fontSize: 11,
                                    fontFamily: 'var(--font-mono)',
                                    color: endpoint.enabled === false ? 'var(--color-text-muted)' : 'var(--color-text-secondary)',
                                    wordBreak: 'break-all',
                                  }}
                                >
                                  {endpoint.url}
                                  {endpoint.enabled === false ? '（已禁用）' : ''}
                                </span>
                              ))}
                            </div>
                          )}
                        />
                        <MobileField
                          label="代理"
                          value={(() => {
                            const mode = resolveSiteProxyMode(site, proxyPool);
                            const label = mode === 'custom' ? tr('自定义代理') : mode === 'pool' ? tr('代理池') : mode === 'system' ? tr('系统代理') : tr('直连');
                            return (
                              <button
                                type="button"
                                className={`badge ${mode === 'direct' ? 'badge-muted' : 'badge-info'} billing-rate-badge`}
                                style={{ fontSize: 11, cursor: 'pointer' }}
                                title={tr('点击编辑该站点的代理设置')}
                                onClick={() => navigate(buildSiteFocusPath(site.id, { editField: 'proxy' }))}
                              >
                                {label}{mode === 'pool' ? ` · ${proxyPoolLabel(proxyPool, site.proxyId)}` : ''}
                              </button>
                            );
                          })()}
                        />
                        <MobileField
                          label="外部签到站URL"
                          value={site.externalCheckinUrl ? (
                            <a
                              href={site.externalCheckinUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="sites-url-link"
                              style={{
                                fontSize: 12,
                                fontFamily: 'var(--font-mono)',
                                color: 'var(--color-primary)',
                                textDecoration: 'underline',
                                wordBreak: 'break-all',
                              }}
                            >
                              {site.externalCheckinUrl}
                            </a>
                          ) : '-'}
                        />
                        <MobileField
                          label="自定义头"
                          value={hasConfiguredCustomHeaders(site.customHeaders) ? '已配置' : '-'}
                        />
                        <MobileField
                          label="创建时间"
                          value={formatDateTimeLocal(site.createdAt)}
                        />
                        <div className="mobile-card-actions">
                          <button
                            onClick={() => handleTogglePin(site)}
                            disabled={pinningSiteId === site.id}
                            className={`btn btn-link ${site.isPinned ? 'btn-link-warning' : 'btn-link-primary'}`}
                          >
                            {pinningSiteId === site.id ? <span className="spinner spinner-sm" /> : (site.isPinned ? '取消置顶' : '置顶')}
                          </button>
                          <button
                            onClick={() => handleToggleExcludeBalance(site)}
                            disabled={togglingBalanceSiteId === site.id}
                            className={`btn btn-link ${site.excludeFromTotalBalance ? 'btn-link-warning' : 'btn-link-muted'}`}
                          >
                            {togglingBalanceSiteId === site.id ? <span className="spinner spinner-sm" /> : tr(site.excludeFromTotalBalance ? '计入总余额' : '不计入总余额')}
                          </button>
                          <button
                            onClick={() => handleToggleBalanceCapability(site)}
                            disabled={togglingBalanceCapabilitySiteId === site.id}
                            className={`btn btn-link ${site.balanceCapability === 'none' ? 'btn-link-warning' : 'btn-link-muted'}`}
                            title={tr('该站点无需余额数据')}
                          >
                            {togglingBalanceCapabilitySiteId === site.id ? <span className="spinner spinner-sm" /> : tr(site.balanceCapability === 'none' ? '恢复余额读取' : '无需余额数据')}
                          </button>
                          {sortMode === 'custom' && (
                            <>
                              <button
                                onClick={() => handleMoveCustomOrder(site, 'up')}
                                disabled={orderingSiteId === site.id}
                                className="btn btn-link"
                              >
                                ↑ 上移
                              </button>
                              <button
                                onClick={() => handleMoveCustomOrder(site, 'down')}
                                disabled={orderingSiteId === site.id}
                                className="btn btn-link"
                              >
                                ↓ 下移
                              </button>
                            </>
                          )}
                          <button
                            onClick={() => handleDelete(site)}
                            disabled={deleting === site.id}
                            className="btn btn-link btn-link-danger"
                          >
                            {deleting === site.id ? <span className="spinner spinner-sm" /> : null}
                            删除
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </MobileCard>
                );
              })}
            </div>
          ) : (
            <table className="data-table sites-table">
              <thead>
                <tr>
                  <th style={{ width: 44 }}>
                    <input
                      type="checkbox"
                      checked={allVisibleSitesSelected}
                      ref={(el) => {
                        if (!el) return;
                        // 三态纯可见集口径：部分勾选 → indeterminate；不可见勾选项不参与（由计数后缀表达）
                        el.indeterminate = selectedVisibleSiteIds.length > 0 && !allVisibleSitesSelected;
                      }}
                      onChange={(e) => toggleSelectAllVisible(e.target.checked)}
                    />
                  </th>
                  <th>名称</th>
                  <th>外部签到站URL</th>
                  <th>总余额</th>
                  {/* S6 / T8.9：汇率状态列。自动探测 / 手动覆盖 / 未知三种可区分，
                      未知意味着该站点不会计入人民币合计（R7）。 */}
                  <th>汇率</th>
                  <th>状态</th>
                  <th>代理</th>
                  <th>权重</th>
                  <th>最大并发</th>
                  <th>平台</th>
                  <th>创建时间</th>
                  <th className="sites-actions-col" style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {sortedSites.map((site, i) => (
                  <tr
                    key={site.id}
                    data-testid={`site-row-${site.id}`}
                    ref={(node) => {
                      if (node) rowRefs.current.set(site.id, node);
                      else rowRefs.current.delete(site.id);
                    }}
                    onClick={(event) => handleSiteRowClick(site.id, event)}
                    className={`animate-slide-up stagger-${Math.min(i + 1, 5)} row-selectable ${selectedSiteIds.includes(site.id) ? 'row-selected' : ''} ${highlightSiteId === site.id ? 'row-focus-highlight' : ''}`.trim()}
                  >
                    <td>
                      <input
                        data-testid={`site-select-${site.id}`}
                        type="checkbox"
                        checked={selectedSiteIds.includes(site.id)}
                        onChange={(e) => toggleSiteSelection(site.id, e.target.checked)}
                      />
                    </td>
                    <td style={{ fontWeight: 600 }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                        <a
                          href={site.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{
                            color: 'var(--color-text-primary)',
                            textDecoration: 'underline',
                          }}
                        >
                          {site.name}
                        </a>
                        {hasConfiguredCustomHeaders(site.customHeaders) ? (
                          <span className="badge badge-info" style={{ fontSize: 11 }}>
                            自定义头
                          </span>
                        ) : null}
                        <span className={`badge ${getConfiguredSiteApiEndpoints(site).length > 0 ? 'badge-warning' : 'badge-muted'}`} style={{ fontSize: 11 }}>
                          API 地址: {buildSiteApiEndpointSummary(site)}
                        </span>
                      </div>
                    </td>
                    <td className="sites-url-cell" style={{ maxWidth: 300 }}>
                      {site.externalCheckinUrl ? (
                        <a
                          href={site.externalCheckinUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="sites-url-link"
                          style={{
                            fontSize: 12,
                            fontFamily: 'var(--font-mono)',
                            color: 'var(--color-primary)',
                            textDecoration: 'underline',
                            wordBreak: 'break-all',
                          }}
                        >
                          {site.externalCheckinUrl}
                        </a>
                      ) : null}
                    </td>
                    <td className="site-balance-cell">
                      <SiteBalanceDisplay
                        siteId={site.id}
                        rowRate={site.billingProfile?.cnyPerUsd}
                          billingProfile={site.billingProfile}
                        balance={site.totalBalance}
                        balanceAvailability={site.balanceAvailability}
                        balanceAvailabilityReason={site.balanceAvailabilityReason}
                        balanceUnlimitedQuota={site.balanceUnlimitedQuota}
                        summary={site.subscriptionSummary}
                      />
                    </td>
                    <td>
                      {(() => {
                        // T8.9：三态区分。null 汇率一律标「未知」，不显示换算值。
                        const profile = site.billingProfile;
                        const rate = Number(profile?.cnyPerUsd);
                        const known = Number.isFinite(rate) && rate > 0;
                        // F8 第 3 期：标记了"没有余额接口"的站点，在汇率徽标后补一枚说明。
                        const noBalanceCapability = site.balanceCapability === 'none' ? (
                          <span
                            className="badge badge-muted"
                            style={{ fontSize: 11, marginLeft: 6 }}
                            title={tr('该站点无需余额数据')}
                          >
                            {tr('无需余额数据')}
                          </span>
                        ) : null;
                        if (!known) {
                          // F4：badge 改成按钮，点击直达编辑弹窗的汇率输入框。
                          // 用原生 title（与顶栏同一套约定），不用 data-tooltip——后者在
                          // App.topbar-tooltips.test 里被明确限制，且长文案分段要靠真 DOM 弹层。
                          return (
                            <>
                              <button
                                type="button"
                                className="badge badge-warning billing-rate-badge"
                                style={{ fontSize: 11, cursor: 'pointer' }}
                                title={tr('未探测到充值价，该站点不计入人民币合计；点击直接填写充值价')}
                                onClick={() => navigate(buildSiteFocusPath(site.id, { editField: 'cnyRate' }))}
                              >
                                {tr('充值价未知')}
                              </button>
                              {noBalanceCapability}
                            </>
                          );
                        }
                        const source = String(profile?.rateSource || '');
                        // F7：已知汇率的标签同样可点，直达编辑弹窗的汇率输入框。
                        // 未知态本来就有这个入口，已知态却只能看不能改，用户要改一个
                        // 已经探测到的汇率得先展开行、再进编辑、再展开计费参数，路径过长。
                        return (
                          <>
                            <button
                              type="button"
                              className={`badge ${source === 'manual' ? 'badge-info' : 'badge-success'} billing-rate-badge`}
                              style={{ fontSize: 11, cursor: 'pointer' }}
                              title={`${source === 'manual' ? tr('用户手动维护') : tr('自动探测')}；${tr('点击修改充值价')}`}
                              onClick={() => navigate(buildSiteFocusPath(site.id, { editField: 'cnyRate' }))}
                            >
                              ¥{rate}{source === 'manual' ? ` · ${tr('手动')}` : ` · ${tr('自动')}`}
                            </button>
                            {noBalanceCapability}
                          </>
                        );
                      })()}
                    </td>
                    <td>
                      <span className={`badge ${site.status === 'disabled' ? 'badge-muted' : 'badge-success'}`} style={{ fontSize: 11 }}>
                        {site.status === 'disabled' ? '禁用' : '启用'}
                      </span>
                    </td>
                    <td>
                      {(() => {
                        const mode = resolveSiteProxyMode(site, proxyPool);
                        const label = mode === 'custom' ? tr('自定义代理') : mode === 'pool' ? tr('代理池') : mode === 'system' ? tr('系统代理') : tr('直连');
                        return (
                          <button
                            type="button"
                            className={`badge ${mode === 'direct' ? 'badge-muted' : 'badge-info'} billing-rate-badge`}
                            style={{ fontSize: 11, cursor: 'pointer' }}
                            title={tr('点击编辑该站点的代理设置')}
                            onClick={() => navigate(buildSiteFocusPath(site.id, { editField: 'proxy' }))}
                          >
                            {label}{mode === 'pool' ? ` · ${proxyPoolLabel(proxyPool, site.proxyId)}` : ''}
                          </button>
                        );
                      })()}
                    </td>
                    <td style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                      {(site.globalWeight || 1).toFixed(2)}
                    </td>
                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {site.maxConcurrency && site.maxConcurrency > 0 ? site.maxConcurrency : '不限制'}
                    </td>
                    <td>
                      <a
                        href={site.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ textDecoration: 'none' }}
                      >
                        <span className={`badge ${platformColors[site.platform || ''] || 'badge-muted'}`}>
                          {site.platform || '-'}
                        </span>
                      </a>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
                      <a
                        href={site.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ color: 'var(--color-text-muted)', textDecoration: 'underline' }}
                      >
                        {formatDateTimeLocal(site.createdAt)}
                      </a>
                    </td>
                    <td className="sites-actions-cell" style={{ textAlign: 'right' }}>
                      <div className="sites-row-actions">
                        <button
                          onClick={() => handleTogglePin(site)}
                          disabled={pinningSiteId === site.id}
                          className={`btn btn-link ${site.isPinned ? 'btn-link-warning' : 'btn-link-primary'}`}
                        >
                          {pinningSiteId === site.id ? <span className="spinner spinner-sm" /> : (site.isPinned ? '取消置顶' : '置顶')}
                        </button>
                        <button
                          onClick={() => handleToggleExcludeBalance(site)}
                          disabled={togglingBalanceSiteId === site.id}
                          className={`btn btn-link ${site.excludeFromTotalBalance ? 'btn-link-warning' : 'btn-link-muted'}`}
                        >
                          {togglingBalanceSiteId === site.id ? <span className="spinner spinner-sm" /> : tr(site.excludeFromTotalBalance ? '计入总余额' : '不计入总余额')}
                        </button>
                        <button
                          onClick={() => handleToggleBalanceCapability(site)}
                          disabled={togglingBalanceCapabilitySiteId === site.id}
                          className={`btn btn-link ${site.balanceCapability === 'none' ? 'btn-link-warning' : 'btn-link-muted'}`}
                          title={tr('该站点无需余额数据')}
                        >
                          {togglingBalanceCapabilitySiteId === site.id ? <span className="spinner spinner-sm" /> : tr(site.balanceCapability === 'none' ? '恢复余额读取' : '无需余额数据')}
                        </button>
                        {sortMode === 'custom' && (
                          <>
                            <button
                              onClick={() => handleMoveCustomOrder(site, 'up')}
                              disabled={orderingSiteId === site.id}
                              className="btn btn-link"
                            >
                              ↑
                            </button>
                            <button
                              onClick={() => handleMoveCustomOrder(site, 'down')}
                              disabled={orderingSiteId === site.id}
                              className="btn btn-link"
                            >
                              ↓
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => handleOpenSiteApiKey(site)}
                          className="btn btn-link btn-link-primary"
                        >
                          添加 Key
                        </button>
                        <button
                          onClick={() => openEdit(site)}
                          className="btn btn-link btn-link-primary"
                        >
                          编辑
                        </button>
                        <button
                          onClick={() => handleToggleStatus(site)}
                          disabled={togglingSiteId === site.id}
                          className={`btn btn-link ${site.status === 'disabled' ? 'btn-link-primary' : 'btn-link-warning'}`}
                        >
                          {togglingSiteId === site.id ? <span className="spinner spinner-sm" /> : (site.status === 'disabled' ? '启用' : '禁用')}
                        </button>
                        <button
                          onClick={() => handleDelete(site)}
                          disabled={deleting === site.id}
                          className="btn btn-link btn-link-danger"
                        >
                          {deleting === site.id ? <span className="spinner spinner-sm" /> : null}
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : (
          <div className="empty-state">
            <svg className="empty-state-icon" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1}
                d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9"
              />
            </svg>
            <div className="empty-state-title">暂无站点</div>
            <div className="empty-state-desc">点击“+ 添加站点”开始使用。</div>
          </div>
        )}
      </div>
    </div>
  );
}
