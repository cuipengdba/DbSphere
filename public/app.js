let csrf = null;
let currentRole = null;
let initialAdminLogin = null;
let currentUsername = '';
let currentOrganization = '';
let nativeOverview = false;
let workspaceData = { session: null, loaded: false, pending: null, runtime: undefined };
let grafanaRequest;
let oidcEnabled = false;
let organizations = [];
let approvalEnabled = false;
let viewerScoped = false;
let selectedAsset = null;
let selectedAssetLayer = null;
let selectedAssetTrendHours = 24;
let assetDetailRequest = 0;
let sampleRequest;
let collectionHistoryRequest;
let engineDiagnosisRequest;
let selectedEvent = null;
let eventRequest = 0;
let eventSection = 'evidence';
let rcaWorkbenchRequest = 0;
let accessDirectoryRequest = 0;
const pageSections = { alerts: 'active', inspections: 'history', settings: 'storage' };
let recentEvents = [];
let allAssets = [];
let assetServerPaging = false;
let assetCursors = [''];
let assetPageIndex = 0;
let assetPageRequest = 0;
let assetSearchTimer = null;
let readinessSelection = new Set();
let eventServerPaging = false;
let eventCursors = [''];
let eventPageIndex = 0;
let eventPageRequest = 0;
let eventSearchTimer = null;
let editingAsset = null;
let pg18Store = false;
let longTermStoreUnavailable = false;
let collectorSchedule = { known: false, enabled: false, intervalMs: 60000, clockOffsetMs: 0 };
const $ = (id) => document.getElementById(id);
const formatTime = (value) => value ? new Date(value).toLocaleString('zh-CN') : '尚无数据';
function assetHealth(asset) {
  if (asset.remoteSite) {
    if (!asset.remoteReceivedAt) return { label: '等待站点上报', kind: 'pending' };
    if (collectorSchedule.known && asset.remoteIntervalSeconds && Date.now() + collectorSchedule.clockOffsetMs - Date.parse(asset.lastSampleAt) >= 2000 * asset.remoteIntervalSeconds) {
      return { label: '站点采样陈旧', kind: 'stale' };
    }
    return asset.lastStatus === 'error' ? { label: '站点采集失败', kind: 'error' } : { label: '站点已上报', kind: 'ok' };
  }
  if (!collectorSchedule.known) return asset.lastStatus === 'ok' ? { label: '正常', kind: 'ok' }
    : asset.lastStatus === 'error' ? { label: '采集失败', kind: 'error' } : { label: '待采集', kind: 'pending' };
  if (!collectorSchedule.enabled) return asset.lastStatus === 'ok' ? { label: '最近一次成功', kind: 'manual' }
    : asset.lastStatus === 'error' ? { label: '最近一次失败', kind: 'error' } : { label: '待采集', kind: 'pending' };
  const sampledAt = Date.parse(asset.lastSampleAt || asset.createdAt);
  if (!Number.isFinite(sampledAt) || Date.now() + collectorSchedule.clockOffsetMs - sampledAt >= 2 * collectorSchedule.intervalMs)
    return { label: asset.lastSampleAt ? '数据陈旧' : '采样未到达', kind: 'stale' };
  return asset.lastStatus === 'ok' ? { label: '近期正常', kind: 'ok' }
    : asset.lastStatus === 'error' ? { label: '采集失败', kind: 'error' } : { label: '待首采', kind: 'pending' };
}
const growthMetric = 'pg.database_growth_bytes_per_day';
const formatAlertValue = (metric, value) => value == null ? '信号缺失' :
  metric === growthMetric ? `${(Number(value) / (1024 ** 3)).toFixed(2)} GiB/日` : String(value);
const views = {
  wallboard: ['资产监控大屏', ''],
  overview: ['全域监控总览', ''],
  monitoring: ['监控工作台', '从集群健康进入实例趋势、等待分析和事件证据。'],
  live: ['实时观测', ''],
  sample: ['原始采样', '查看采样时的指标、来源与采集状态。'],
  collection: ['采集历史', '核对计划任务、采集副本和原始采样。'],
  'engine-diagnosis': ['引擎专项诊断', '按采样时间核对异常、同期指标和恢复证据。'],
  'ha-history': ['主备切换与访问入口', '核对直连角色、读写入口落点和复制进度。'],
  logs: ['日志分析', '按项目、实例与批次查看日志和原始证据。'],
  grafana: ['观测专题', ''],
  storage: ['基础设施监控', ''],
  incidents: ['问题事件', '一个问题，一个事件 ID，一条可追溯的证据链。'],
  assets: ['资产与实例', '纳管数据库、缓存和控制面，查看采集状态与原始证据。'],
  alerts: ['告警与通知', '处理当前告警，管理规则、静默和投递。'],
  inspections: ['巡检与报告', '运行定期检查，查看历史结果和差异。'],
  'service-reports': ['服务报告', '核对服务可用性、维护窗口、缺采和原始证据。'],
  'managed-sites': ['站点管理', '查看站点采集覆盖、最近上报和升级记录。'],
  settings: ['系统状态', '检查监控数据存储与部署状态。']
};

function setView(route, updateHash = true) {
  const [view, query] = route.split('?');
  if (view === 'shared' && currentRole) {
    const share = new URLSearchParams(query).get('id');
    if (/^[a-f0-9-]{36}$/.test(share || '')) {
      setView('incidents', false);
      void api(`/api/event-shares/${share}`).then(result => openEvent(result.eventId)).catch(error => notice(error.message, true));
      return;
    }
  }
  const selected = Object.hasOwn(views, view) && (view !== 'wallboard' || nativeOverview) &&
    (view !== 'managed-sites' || ['admin', 'operator'].includes(currentRole)) &&
    (view !== 'logs' || nativeOverview && currentRole === 'admin') ? view :
    nativeOverview ? 'wallboard' : 'overview';
  const params = new URLSearchParams(query);
  if (document.body.dataset.activeView !== selected) {
    notice('');
    for (const dialog of document.querySelectorAll('.monitor-graph-dialog[open]')) dialog.close();
  }
  document.body.dataset.activeView = selected;
  if (selected !== 'assets' && $('asset-dialog').open) resetEdit();
  for (const section of document.querySelectorAll('[data-view]'))
    section.hidden = section.dataset.view !== selected ||
      ((section.id === 'admin-audit-panel' || section.id === 'collector-status-panel') && currentRole !== 'admin');
  for (const button of document.querySelectorAll('[data-nav]')) {
    if (button.dataset.nav === 'managed-sites') button.hidden = !['admin', 'operator'].includes(currentRole);
    const active = button.dataset.nav === selected;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('view-title').textContent = views[selected][0];
  $('view-description').textContent = views[selected][1];
  if (selected === 'monitoring' && !updateHash) monitoring.restore(params);
  if (selected === 'live' && !updateHash) live.restore(params);
  if (selected === 'wallboard' && !updateHash) wallboard.restore(params);
  if (pageSections[selected]) {
    const section = params.get('section');
    if (selected === 'alerts' && section === 'rca' && currentRole === 'admin') {
      showSection(selected, section, params.get('event'), params.get('rule'));
    } else if (selected === 'alerts' && section === 'routes' && currentRole === 'admin') {
      showSection(selected, section);
    } else {
      showSection(selected, selected === 'settings' && ['storage', 'collector', 'platform', 'organizations', 'access', 'audit', 'history-tiers', 'ai-model', 'entitlement'].includes(section) ? section : pageSections[selected]);
    }
  }
  monitoring.setVisible(selected === 'monitoring');
  live.setVisible(selected === 'live' && !!currentRole);
  wallboard.setVisible(selected === 'wallboard' && !!currentRole);
  logAnalysis.show(selected === 'logs', params);
  containerStorage.show(selected === 'storage' && !!currentRole, params);
  if (selected === 'overview' && (!updateHash || query)) operationsOverview.restore(params);
  showOverview(selected === 'overview');
  showGrafanaView(selected === 'grafana' ? params : null);
  showSample(selected === 'sample' && currentRole ? params : null);
  if (selected === 'service-reports' && currentRole) void showServiceOperations('reports', params);
  if (selected === 'managed-sites') void showManagedSites();
  void showCollectionHistory(selected === 'collection' && currentRole ? params : null);
  void showEngineDiagnosis(selected === 'engine-diagnosis' && currentRole ? params : null);
  void showHAHistory(selected === 'ha-history' && currentRole ? params : null);
  if (selected === 'assets' && currentRole === 'admin' && !currentOrganization) {
    $('asset-import-panel').dispatchEvent(new CustomEvent('onboarding-route', {detail: params.get('batch')}));
  }
  if (selected === 'assets' && currentRole && sampleUUID.test(params.get('asset') || '')) {
    void showAsset(params.get('asset')).then(() => $('detail').scrollIntoView({ block: 'start' }))
      .catch(error => notice(error.message, true));
  }
  if (updateHash) {
    const next = selected === 'monitoring' ? monitoring.route() : selected === 'live' ? live.route() :
      selected === 'wallboard' ? wallboard.route() : query ? route : selected;
    if (location.hash !== `#${next}`) history.pushState(null, '', `#${next}`);
  }
  if (currentRole && nativeOverview && !['overview', 'live', 'sample', 'collection', 'grafana', 'wallboard', 'logs'].includes(selected) && !workspaceData.loaded)
    void prepareWorkspace().catch(error => notice(error.message, true));
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (selected === 'incidents' && !updateHash) {
    const id = params.get('event');
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    if (uuid.test(id || '')) {
      const asset = params.get('asset');
      const from = Date.parse(params.get('from'));
      const to = Date.parse(params.get('to'));
      let back = eventMonitoringReturn(params.get('return'));
      if (!back && uuid.test(asset || '') && Number.isFinite(from) && Number.isFinite(to) && to > from) {
        if (params.get('origin') === 'storage') {
          const query = new URLSearchParams({asset, event: id, mode: 'history', from: new Date(from).toISOString(), to: new Date(to).toISOString()});
          for (const key of ['container', 'device', 'pvc', 'pvcUid']) if (params.get(key)) query.set(key, params.get(key));
          if (params.get('pvcUid')) query.set('topic', 'claims');
          back = 'storage?' + query;
        } else back = 'live?' + new URLSearchParams({asset, from: new Date(from).toISOString(), end: new Date(to).toISOString()});
      }
      void openEvent(id, false, back);
    }
  }
}

function showSection(view, section, eventId, ruleCode) {
  if (view === 'settings' && currentRole !== 'admin') section = 'storage';
  if (view === 'settings' && section === 'ai-model' && !nativeOverview) section = 'storage';
  if (view === 'settings' && currentOrganization && ['collector', 'platform', 'ai-model', 'entitlement'].includes(section)) section = 'organizations';
  if (view === 'alerts' && section === 'rca' && (currentRole !== 'admin' || currentOrganization)) section = 'active';
  if (view === 'alerts' && section === 'routes' && currentRole !== 'admin') section = 'active';
  pageSections[view] = section;
  for (const button of document.querySelectorAll(`[data-view="${view}"] [data-section]`)) {
    button.setAttribute('aria-pressed', String(button.dataset.section === section));
    button.hidden = (button.classList.contains('admin-only') && currentRole !== 'admin') ||
      (button.classList.contains('platform-only') && !!currentOrganization) ||
      (button.dataset.section === 'ai-model' && !nativeOverview);
  }
  for (const panel of document.querySelectorAll(`[data-view="${view}"][data-section-panel], [data-view="${view}"] [data-section-panel]`)) {
    panel.hidden = panel.dataset.sectionPanel !== section || (panel.classList.contains('admin-only') && currentRole !== 'admin');
  }
  if (view === 'alerts' && section === 'rca') void renderRCAWorkbench(eventId, ruleCode);
  if (view === 'alerts' && section === 'routes') void showServiceOperations('routes', new URLSearchParams());
  if (view === 'settings' && section === 'access') void loadAccessDirectory();
  if (view === 'settings' && section === 'platform') void loadPlatformStatus();
  if (view === 'settings' && section === 'ai-model') void loadAIModelSettings();
  if (view === 'settings' && section === 'ai-model') void loadAIEntitlement();
  if (view === 'settings' && section === 'entitlement') void loadEntitlement();
  if (view === 'settings' && section === 'organizations') void loadOrganizations();
  if (view === 'settings' && section === 'audit') renderOrganizationAudit();
  if (view === 'settings' && section === 'history-tiers') void loadHistoryPolicies();
}

const entitlementPath = '/api/admin/deployment-entitlement';
let entitlementRequest = 0;
$('entitlement-refresh').addEventListener('click', () => void loadEntitlement());
const entitlementExport = $('entitlement-export');
entitlementExport.addEventListener('click', async () => {
  entitlementExport.disabled = true;
  try {
    const usage = await api(`${entitlementPath}?export=usage`);
    const url = URL.createObjectURL(new Blob([JSON.stringify(usage, null, 2)], {type:'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'dbsphere-entitlement-usage.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch (error) {
    $('entitlement-status').textContent = error.message;
  } finally {
    entitlementExport.disabled = false;
  }
});
$('entitlement-form').addEventListener('submit', event => {
  event.preventDefault();
  const file = event.currentTarget.elements.license.files[0];
  if (file && file.size <= 16384) void loadEntitlement(file);
  else $('entitlement-status').textContent = '请选择不超过 16 KiB 的授权文件。';
});

async function loadEntitlement(file) {
  const request = ++entitlementRequest;
  const status = $('entitlement-status');
  const details = $('entitlement-details');
  const form = $('entitlement-form');
  form.querySelector('fieldset').disabled = true;
  status.textContent = file ? '正在验签并导入…' : '正在读取部署授权…';
  try {
    const value = await api(entitlementPath, file ? 'PUT' : 'GET', file);
    if (request !== entitlementRequest) return;
    const labels = {community:'社区部署', awaiting_license:'待导入授权', invalid:'当前授权验签失败',
      active:'授权有效', expired:'授权已到期', pending:'授权尚未生效', clock_skew:'服务器时钟异常'};
    const license = value.license;
    const values = [['部署编号',value.deploymentId], ['资产用量',`${value.assetCount} / ${license?.assetLimit ?? '—'}`],
      ['站点用量',`${value.siteCount} / ${license?.siteLimit ?? '—'}`]];
    if (value.issuerFingerprint) values.push(['授权方公钥指纹',value.issuerFingerprint]);
    if (license) values.push(['授权有效期',`${formatTime(license.startsAt)} 至 ${formatTime(license.expiresAt)}`],
      ['续期序号',license.sequence], ['最近导入',`${value.installedBy || '—'} · ${formatTime(value.installedAt)}`]);
    details.replaceChildren(...values.flatMap(([label, value]) => [cell('dt',label),cell('dd',String(value))]));
    status.textContent = `${file ? '已导入 · ' : ''}${labels[value.status] || value.status}`;
    form.reset();
    form.hidden = !value.issuerFingerprint;
    entitlementExport.hidden = false;
  } catch (error) {
    if (request === entitlementRequest) status.textContent = error.message;
  } finally {
    if (request === entitlementRequest) form.querySelector('fieldset').disabled = false;
  }
}

async function showServiceOperations(tool, params) {
  const state = workspaceData;
  const view = tool === 'reports' ? 'service-reports' : 'alerts';
  if (currentRole === 'admin') await loadOrganizations(false);
  if (state !== workspaceData || document.body.dataset.activeView !== view ||
      (tool === 'routes' && pageSections.alerts !== 'routes')) return;
  const panel = $(tool === 'reports' ? 'service-reports-workspace' : 'notification-routes-workspace');
  window.DbSphereServiceOperations[tool](panel, params, {api, role: currentRole, formatTime,
    organization: currentOrganization, options: organizationOptions(), defaultOrganization: defaultOrganizationID});
}

async function showManagedSites() {
  const state = workspaceData;
  if (currentRole === 'admin' && !currentOrganization) await loadOrganizations(false);
  if (state !== workspaceData || document.body.dataset.activeView !== 'managed-sites') return;
  window.DbSphereManagedSites.render($('managed-sites-workspace'), {api, formatTime,
    admin:currentRole === 'admin', platform:currentRole === 'admin' && !currentOrganization,
    organizations:organizationOptions(), defaultOrganization:defaultOrganizationID});
}

let aiModelSettings = null;
let aiModelRequest = 0;
const aiModelForm = $('ai-model-form');
const aiModelFields = aiModelForm.querySelector('fieldset');
const aiModelPath = '/api/admin/ai-model';

async function loadAIModelSettings(message = '') {
  const request = ++aiModelRequest;
  aiModelFields.disabled = true;
  $('ai-model-status').textContent = '正在读取模型配置';
  try {
    const settings = await api(aiModelPath);
    if (request !== aiModelRequest) return;
    aiModelSettings = settings;
    const fields = aiModelForm.elements;
    for (const key of ['endpoint', 'model', 'dailyLimit', 'reviewSeconds', 'mode', 'organizationId', 'caRef', 'keyRef']) fields[key].value = settings[key] ?? '';
    for (const key of ['enabled', 'reviewSchema', 'autoSummary']) fields[key].checked = settings[key];
    fields.apiKey.value = '';
    fields.apiKey.placeholder = settings.hasKey ? '已配置 · 留空保留原密钥' : '如接口需要，请输入密钥';
    fields.clearKey.checked = false;
    fields.clearKey.disabled = !settings.hasKey;
    $('ai-model-reset').disabled = !settings.overridden;
    const state = settings.invalid ? '接口来源未获授权' : settings.enabled ? '模型已启用' : '模型未启用';
    $('ai-model-status').textContent = [message, state, settings.overridden ? '平台配置' : '环境配置'].filter(Boolean).join(' · ');
    aiModelFields.disabled = false;
  } catch (error) {
    if (request === aiModelRequest) $('ai-model-status').textContent = error.message;
  }
}

async function updateAIModel(action) {
  if (!aiModelSettings || aiModelFields.disabled || (action !== 'reset' && !aiModelForm.reportValidity())) return;
  const request = aiModelRequest;
  const fields = aiModelForm.elements;
  const revision = aiModelSettings.revision;
  const endpoint = fields.endpoint.value.trim();
  const payload = {revision, endpoint, model: fields.model.value.trim(), apiKey: fields.apiKey.value,
    mode: fields.mode.value, organizationId: fields.organizationId.value.trim(),
    caRef: fields.caRef.value.trim(), keyRef: fields.keyRef.value.trim(),
    keepKey: aiModelSettings.hasKey && !fields.apiKey.value && !fields.clearKey.checked && endpoint === aiModelSettings.endpoint,
    dailyLimit: fields.dailyLimit.valueAsNumber, reviewSeconds: fields.reviewSeconds.valueAsNumber,
    enabled: fields.enabled.checked, reviewSchema: fields.reviewSchema.checked, autoSummary: fields.autoSummary.checked};
  aiModelFields.disabled = true;
  $('ai-model-status').textContent = action === 'test' ? '正在测试模型接口' : '正在保存配置';
  try {
    if (action === 'test') {
      await api(aiModelPath + '/test', 'POST', payload);
      if (request === aiModelRequest) $('ai-model-status').textContent = '连通性测试成功 · 接口返回了有效响应';
    } else {
      await api(aiModelPath, action === 'reset' ? 'DELETE' : 'PUT', action === 'reset' ? {revision} : payload);
      if (request === aiModelRequest) await loadAIModelSettings(action === 'reset' ? '已恢复环境配置' : '已保存');
    }
  } catch (error) {
    if (request !== aiModelRequest) return;
    $('ai-model-status').textContent = error.message;
  } finally {
    if (request === aiModelRequest) aiModelFields.disabled = false;
  }
}

aiModelForm.addEventListener('submit', event => { event.preventDefault(); void updateAIModel('save'); });
$('ai-model-test').addEventListener('click', () => void updateAIModel('test'));
$('ai-model-reset').addEventListener('click', () => void updateAIModel('reset'));
$('ai-model-refresh').addEventListener('click', () => void loadAIModelSettings());

const aiEntitlementForm = $('ai-entitlement-form');
async function loadAIEntitlement(file) {
  const status = $('ai-entitlement-status');
  try {
    const state = await api('/api/admin/ai-entitlement', file ? 'PUT' : 'GET', file);
    const labels = {disabled:'企业 AI 未配置授权公钥', awaiting_license:'待导入授权', invalid:'授权验签失败',
      active:'授权有效', expired:'授权已到期', pending:'授权尚未生效', clock_skew:'服务器时钟异常'};
    status.textContent = [labels[state.status] || state.status, state.deploymentId,
      state.license && '有效期至 ' + formatTime(state.license.expiresAt)].filter(Boolean).join(' · ');
    aiEntitlementForm.hidden = !state.issuerFingerprint;
    if (file) aiEntitlementForm.reset();
  } catch (error) {
    status.textContent = error.message;
  }
}
aiEntitlementForm.addEventListener('submit', event => {
  event.preventDefault();
  const file = aiEntitlementForm.elements.license.files[0];
  if (file && file.size <= 16384) void loadAIEntitlement(file);
  else $('ai-entitlement-status').textContent = '请选择不超过 16 KiB 的授权文件。';
});

const accessRoleLabels = { admin: '管理员', operator: '值班员', viewer: '只读查看', approver: '独立审批' };
const workActionLabels = { collect_once: '只读采样', inspect_once: '运行巡检', verify_restore: '隔离恢复核验', analyze_relation: '单表 ANALYZE' };
const workErrorLabels = { execution_timeout: '达到执行期限', restore_marker_mismatch: '恢复数据标记不匹配',
  execution_profile_unavailable: '执行配置已变更或不可用', execution_failed: '执行失败' };

function accessField(form, label, field) {
  const container = cell('label', label);
  container.append(field);
  form.append(container);
  return field;
}

function accessInput(form, label, name, value, attributes = {}) {
  const field = Object.assign(document.createElement('input'), { name, value }, attributes);
  return accessField(form, label, field);
}

function accessSelect(form, label, name, entries, selected, multiple = false) {
  const field = Object.assign(document.createElement('select'), { name, multiple });
  for (const [value, title] of entries) {
    const isSelected = selected.includes(value);
    field.add(new Option(title, value, isSelected, isSelected));
  }
  return accessField(form, label, field);
}

function accessForm(title, parent, existing, save) {
  const section = cell(existing ? 'details' : 'div', '', 'settings-details');
  section.append(cell(existing ? 'summary' : 'h4', title));
  const form = cell('form', '', 'response-form');
  section.append(form);
  parent.append(section);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await save(new FormData(form));
      form.reset();
      notice('已保存账号或团队设置。');
      await loadAccessDirectory(true);
    } catch (error) {
      notice(error.message, true);
      button.disabled = false;
    }
  });
  return form;
}

const defaultOrganizationID = '00000000-0000-4000-8000-000000000001';
const organizationOptions = () => organizations.map(organization => [organization.id, organization.name]);
const organizationName = id => organizations.find(organization => organization.id === (id || defaultOrganizationID))?.name || '默认组织';

async function loadOrganizations(render = true) {
  const state = workspaceData;
  const target = $('organization-list');
  try {
    const response = await api('/api/admin/organizations');
    if (workspaceData !== state) return;
    organizations = response.organizations || [];
    if (render) target.replaceChildren(...organizations.map(renderOrganization));
  } catch (error) {
    if (render) target.replaceChildren(cell('p', error.message, 'warning'));
  }
}

function renderOrganization(item) {
  const section = cell('details', '', 'settings-details');
  const container = cell('div', '', 'list');
  section.append(cell('summary', `${item.name} · ${item.id}`), container);
  section.addEventListener('toggle', () => {
    if (section.open && !container.hasChildNodes()) void loadOrganizationAI(item.id, container);
  });
  return section;
}

const enterpriseAITopics = [['event', '事件核查'], ['sql', 'SQL 性能'], ['ha', '主备分析'], ['recovery', '恢复验证']];
async function loadOrganizationAI(id, container) {
  const path = '/api/admin/ai-organizations/' + encodeURIComponent(id);
  const status = cell('p', '正在读取企业 AI 策略', 'hint');
  status.setAttribute('role', 'status');
  container.replaceChildren(status);
  try {
    const current = await api(path);
    const form = cell('form', '', 'response-form');
    const fields = {};
    const defaults = [
      ['endpoint','接口地址','url',''], ['model','模型名称','text',''],
      ['caRef','证书引用','text',''], ['keyRef','密钥引用','text',''], ['apiKey','API 密钥','password',''],
      ['dailyLimit','每日请求上限','number',20], ['dailyTokens','每日 token 上限','number',50000],
      ['reviewSeconds','推理超时（秒）','number',28], ['concurrency','并发审核数','number',1], ['queueSize','排队上限','number',5]
    ];
    for (const [key,label,type,fallback] of defaults) {
      const field = Object.assign(document.createElement('input'), {type, value: current[key] || fallback});
      if (type === 'number') { field.min = 1; field.required = true; }
      if (type === 'password') field.autocomplete = 'new-password';
      fields[key] = accessField(form,label,field);
    }
    for (const [key,label] of [
      ['enabled','启用企业模型'], ['reviewSchema','要求结构化响应'], ['sendTimestamps','发送采样时间'],
      ['sendMetrics','发送指标'], ['sendPlan','发送计划摘要'], ['sendQuestion','发送值班员问题'], ['sendRunbooks','发送审核过的手册摘录']
    ]) fields[key] = accessField(form,label,Object.assign(document.createElement('input'), {type:'checkbox',checked: Boolean(current[key])}));
    const save = cell('button','保存企业 AI 策略');
    form.append(save);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const payload = Object.fromEntries(Object.entries(fields).map(([key,field]) =>
        [key, field.type === 'checkbox' ? field.checked : field.type === 'number' ? field.valueAsNumber : field.value.trim()]));
      payload.apiKey = fields.apiKey.value;
      payload.revision = current.revision;
      payload.keepKey = current.hasKey && !payload.apiKey && payload.endpoint === current.endpoint && !payload.keyRef;
      save.disabled = true;
      try {
        await api(path,'PUT',payload);
        await loadOrganizationAI(id,container);
        container.querySelector('[role=status]').textContent = '企业 AI 策略已保存';
      } catch (error) {
        status.textContent = error.message;
      } finally { save.disabled = false; }
    });
    const runbook = cell('details','','settings-details');
    const editor = cell('div','','list');
    runbook.append(cell('summary','AI 手册摘录'),editor);
    runbook.addEventListener('toggle', () => {
      if (runbook.open && !editor.hasChildNodes()) renderAIRunbook(path, editor);
    });
    const usage = cell('a','下载 AI 用量 CSV');
    usage.href = '/api/admin/ai-usage?format=csv&organizationId=' + encodeURIComponent(id);
    usage.download = 'dbsphere-ai-usage.csv';
    status.textContent = current.invalid ? '配置的模型暂不可用' : current.enabled ? '组织模型已启用' : '组织模型未启用';
    container.append(form, runbook, usage);
  } catch (error) { status.textContent = error.message; }
}

function renderAIRunbook(path, container) {
  const form = cell('form','','response-form');
  const topic = document.createElement('select');
  for (const [value,label] of enterpriseAITopics) topic.add(new Option(label,value));
  accessField(form,'专题',topic);
  const title = accessField(form,'标题',Object.assign(document.createElement('input'),{maxLength:100}));
  const excerpt = accessField(form,'审核后的摘录',Object.assign(document.createElement('textarea'),{rows:4,maxLength:1600}));
  const save = cell('button','保存手册摘录');
  const status = cell('p','','hint');
  status.setAttribute('role','status');
  form.append(save,status);
  container.append(form);
  let revision = 0;
  let sequence = 0;
  const load = async (method = 'GET') => {
    const request = ++sequence;
    save.disabled = true;
    try {
      const item = await api(path + '/runbooks/' + topic.value,method,
        method === 'PUT' ? {revision,title:title.value,excerpt:excerpt.value} : undefined);
      if (request !== sequence) return;
      revision = item.revision;
      title.value = item.title;
      excerpt.value = item.excerpt;
      status.textContent = method === 'PUT' ? '摘录已保存' : '';
    } catch (error) {
      if (request === sequence) status.textContent = error.message;
    } finally { if (request === sequence) save.disabled = false; }
  };
  topic.addEventListener('change',() => void load());
  form.addEventListener('submit',event => {event.preventDefault(); void load('PUT');});
  void load();
}

function renderOrganizationAudit() {
  const target = $('organization-audit');
  target.replaceChildren();
  const controls = cell('div', '', 'section-actions');
  const select = document.createElement('select');
  select.setAttribute('aria-label', '审计组织');
  for (const [id, name] of organizationOptions()) select.add(new Option(name, id, id === defaultOrganizationID, id === defaultOrganizationID));
  if (!select.options.length) select.add(new Option('默认组织', currentOrganization || defaultOrganizationID));
  const download = cell('a', '导出可验证审计 JSON');
  const fingerprint = cell('p', '', 'hint');
  const auditPath = () => `/api/admin/organization-audit?organizationId=${encodeURIComponent(select.value)}`;
  let pending = 0;
  const update = async () => {
    const request = ++pending;
    download.href = auditPath();
    fingerprint.textContent = '正在读取审计完整性信息…';
    try {
      const proof = await api(auditPath());
      if (request === pending) fingerprint.textContent = `已核验 ${proof.headSequence} 条审计记录 · 验证公钥指纹 ${proof.keyFingerprint}`;
    } catch (error) { if (request === pending) fingerprint.textContent = error.message; }
  };
  select.addEventListener('change', update);
  controls.append(select, download);
  target.append(controls, fingerprint, cell('p', '使用发布包的 verify-audit 命令可离线核对签名与链条。', 'hint'));
  void update();
}

async function loadAccessDirectory(saved = false) {
  const content = $('access-directory-content');
  const request = ++accessDirectoryRequest;
  const session = workspaceData.session;
  const mayRender = () => request === accessDirectoryRequest && session === workspaceData.session &&
    (saved || !content.contains(document.activeElement) || !document.activeElement.closest('form'));
  let directory;
  try {
    directory = await api('/api/admin/access');
  } catch (error) {
    if (mayRender()) content.replaceChildren(cell('p', error.message, 'empty'));
    return;
  }
  if (!mayRender()) return;
  const { accounts = [], teams = [] } = directory;
  if (directory.organizations) organizations = directory.organizations;
  const teamPanel = cell('div', '', 'list');
  teamPanel.append(cell('h3', '项目团队'));
  for (const team of [null, ...teams]) {
    const form = accessForm(team ? organizationName(team.organizationId) + ' · ' + team.project + ' / ' + team.name : '新建团队', teamPanel, !!team, data => {
      const rawIDs = data.get('assetIds').split(/[\s,，]+/).filter(Boolean);
      return api(team ? '/api/admin/teams/' + team.id : '/api/admin/teams', team ? 'PATCH' : 'POST', {
        project: data.get('project').trim(), name: data.get('name').trim(), assetIds: [...new Set(rawIDs)], organizationId: data.get('organizationId') || ''
      });
    });
    if (!team && !currentOrganization && organizations.length) accessSelect(form, '所属组织', 'organizationId', organizationOptions(), [defaultOrganizationID]);
    accessInput(form, '项目', 'project', team?.project || '', { required: true, maxLength: 80 });
    accessInput(form, '团队名称', 'name', team?.name || '', { required: true, maxLength: 80 });
    const ids = Object.assign(document.createElement('textarea'), { name: 'assetIds', rows: 2, value: (team?.assetIds || []).join('\n') });
    accessField(form, '资产 ID（空格、逗号或换行分隔）', ids);
    form.append(cell('button', team ? '保存团队' : '创建团队'));
    form.lastChild.type = 'submit';
  }
  const accountPanel = cell('div', '', 'list');
  accountPanel.append(cell('h3', '独立账号'));
  for (const account of [null, ...accounts]) {
    const form = accessForm(account ? account.username + ' · ' + accessRoleLabels[account.role] : '新建或迁移账号', accountPanel, !!account, data => {
      const update = { role: data.get('role'), teamIds: data.getAll('teamIds'), enabled: data.get('enabled') === 'on', organizationId: data.get('organizationId') || '' };
      if (oidcEnabled && (data.get('oidcSubject') || '') !== (account?.oidcSubject || '')) update.oidcSubject = data.get('oidcSubject') || '';
      if (account) return api('/api/admin/accounts/' + account.id, 'PATCH', update);
      return api('/api/admin/accounts', 'POST', { ...update, username: data.get('username').trim(), password: data.get('password'), legacyRole: data.get('legacyRole') });
    });
    if (!account) accessInput(form, '账号', 'username', '', { required: true, minLength: 3, maxLength: 48, pattern: '[a-z][a-z0-9_.\\-]{2,47}', autocomplete: 'off' });
    const organization = !account && !currentOrganization && organizations.length ?
      accessSelect(form, '所属组织', 'organizationId', [['', '默认范围（平台管理员全局）'], ...organizationOptions()], ['']) : null;
    accessSelect(form, '角色', 'role', Object.entries(accessRoleLabels), [account?.role || 'viewer']);
    const teamPicker = accessSelect(form, '团队授权', 'teamIds', [], [], true);
    const updateTeams = () => {
      const selected = account?.organizationId || currentOrganization || organization?.value || defaultOrganizationID;
      teamPicker.replaceChildren(...teams.filter(team => (team.organizationId || defaultOrganizationID) === selected).map(team => {
        const member = account?.teamIds?.includes(team.id) ?? false;
        return new Option(team.project + ' / ' + team.name, team.id, member, member);
      }));
    };
    organization?.addEventListener('change', updateTeams);
    updateTeams();
    if (oidcEnabled) accessInput(form, 'OIDC Subject（可选）', 'oidcSubject', account?.oidcSubject || '', { maxLength: 255, autocomplete: 'off' });
    accessInput(form, '启用账号', 'enabled', 'on', { type: 'checkbox', checked: account?.enabled ?? true });
    if (!account) {
      const password = accessInput(form, '初始密码（至少 12 字符）', 'password', '', { type: 'password', minLength: 12, maxLength: 256, autocomplete: 'new-password', required: true });
      if (!currentOrganization) {
        const legacy = accessSelect(form, '迁移初始凭据', 'legacyRole', [['', '创建新密码'], ['admin', '初始管理员'], ['viewer', '初始只读账号'], ['approver', '初始审批账号']], ['']);
        const updateLegacy = () => {
          legacy.disabled = !!organization?.value;
          if (legacy.disabled) legacy.value = '';
          password.disabled = !!legacy.value;
          password.required = !legacy.value;
          if (legacy.value) form.elements.role.value = legacy.value;
        };
        legacy.addEventListener('change', updateLegacy);
        organization?.addEventListener('change', updateLegacy);
      }
    }
    form.append(cell('button', account ? '保存账号' : '创建账号'));
    form.lastChild.type = 'submit';
    if (!account) continue;
    const rotate = accessForm('轮换凭据 · ' + account.username, accountPanel, true, data =>
      api('/api/admin/accounts/' + account.id + '/rotate', 'POST', { password: data.get('password') }));
    accessInput(rotate, '新密码（会撤销该账号已有会话）', 'password', '', { type: 'password', required: true, minLength: 12, maxLength: 256, autocomplete: 'new-password' });
    rotate.append(cell('button', '轮换密码'));
    rotate.lastChild.type = 'submit';
  }
  content.replaceChildren(teamPanel, accountPanel);
}

const rcaEvaluationLabels = {
  matched: '显示候选', no_candidate: '该事件未产生此候选', disabled: '规则已停用',
  evidence_below_minimum: '支持引用低于规则要求', onset_not_established: '首次观测时间未达到规则要求'
};

async function renderRCAWorkbench(eventId = '', preferredCode = '') {
  const target = $('rca-workbench');
  const request = ++rcaWorkbenchRequest;
  target.replaceChildren(cell('p', '正在读取根因规则…', 'hint'));
  try {
    const { rules } = await api('/api/rca/rules');
    if (request !== rcaWorkbenchRequest) return;
    const active = cell('div', '', 'form-grid rca-rule-picker');
    const picker = document.createElement('select');
    picker.setAttribute('aria-label', '根因规则');
    for (const rule of rules) {
      const option = cell('option', rule.title); option.value = rule.code; picker.append(option);
    }
    if (rules.some(rule => rule.code === preferredCode)) picker.value = preferredCode;
    const pickerField = cell('label', '规则'); pickerField.append(picker);
    const eventField = cell('label', '回放事件 ID');
    const eventInput = document.createElement('input');
    eventInput.setAttribute('aria-label', '回放事件 ID'); eventInput.maxLength = 36; eventInput.value = eventId || '';
    eventField.append(eventInput); active.append(pickerField, eventField);
    const editor = cell('div', '', 'list');
    target.replaceChildren(active, editor);
    let revisionRequest = 0;
    const showRule = async () => {
      const run = ++revisionRequest;
      const rule = rules.find(item => item.code === picker.value);
      editor.replaceChildren();
      if (!rule) return;
      editor.append(cell('p', `当前版本 v${rule.version} · 新版本用于保存后新发生的事件。`, 'hint'));
      const form = cell('form', '', 'form-grid routing-form');
      const field = (labelText, control) => {
        const label = cell('label', labelText);
        control.setAttribute('aria-label', labelText);
        label.append(control); form.append(label);
      };
      const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.checked = rule.enabled;
      const onset = document.createElement('input'); onset.type = 'checkbox'; onset.checked = rule.requireOnset;
      const minimum = document.createElement('input'); minimum.type = 'number'; minimum.min = '0';
      minimum.max = '10'; minimum.required = true; minimum.value = rule.minEvidence;
      const reason = document.createElement('input'); reason.required = true; reason.maxLength = 180;
      field('启用规则', enabled); field('最少支持引用', minimum);
      field('要求首次观测不晚于事件开始', onset); field('版本变更原因', reason);
      const save = cell('button', '保存规则版本'); save.type = 'submit'; form.append(save);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        save.disabled = true;
        try {
          const updated = await api(`/api/rca/rules/${rule.code}`, 'PATCH',
            { expectedVersion: rule.version, enabled: enabled.checked, minEvidence: Number(minimum.value),
              requireOnset: onset.checked, reason: reason.value });
          notice(`已保存根因规则 v${updated.version}。`);
          await renderRCAWorkbench(eventInput.value, rule.code);
        } catch (error) { notice(error.message, true); }
        finally { save.disabled = false; }
      });
      const replay = cell('button', '回放规则', 'ghost small-button'); replay.type = 'button';
      const replayResult = cell('div', '', 'list');
      replay.addEventListener('click', async () => {
        const id = eventInput.value.trim();
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
          notice('请填写有效的事件 ID。', true); return;
        }
        replay.disabled = true;
        try {
          const result = await api(`/api/events/${id}/rca-replay?rule=${encodeURIComponent(rule.code)}`);
          if (run !== revisionRequest || request !== rcaWorkbenchRequest) return;
          const title = cell('p', `${result.eventStatus === 'resolved' ? '已恢复事件' : '事件'} ${result.eventId}`, 'hint');
          replayResult.replaceChildren(title);
          for (const [label, evaluation] of [['事件开始时规则', result.historical], ['当前规则', result.current]]) {
            const row = cell('div', '', 'evidence');
            row.append(cell('strong', `${label} v${evaluation.version} · ${rcaEvaluationLabels[evaluation.outcome] || evaluation.outcome}`));
            const candidate = evaluation.candidate;
            if (candidate?.coverage) row.append(cell('p', `支持引用 ${candidate.coverage.supports} · 反证 ${candidate.coverage.against} · 待核对 ${candidate.coverage.missing}`));
            if (candidate?.timeOrder?.firstObservedAt) row.append(cell('p', `首次观测 ${formatTime(candidate.timeOrder.firstObservedAt)} · 事件开始 ${formatTime(result.eventStartedAt)}`));
            for (const evidence of candidate?.supports || []) {
              if (evidence.startsWith('sample:')) row.append(replaySampleLink(result.assetId, evidence.slice(7)));
            }
            for (const counter of candidate?.against || []) row.append(cell('p', counter, 'warning'));
            for (const gap of candidate?.missing || []) row.append(cell('p', gap, 'hint'));
            replayResult.append(row);
          }
          const link = cell('a', '返回原事件', 'monitor-link');
          link.href = `#incidents?event=${id}`; replayResult.append(link);
        } catch (error) { notice(error.message, true); }
        finally { replay.disabled = false; }
      });
      const history = cell('details', '', 'settings-details');
      history.append(cell('summary', '版本历史'));
      editor.append(form, history, replay, replayResult);
      try {
        const { versions } = await api(`/api/rca/rules/${rule.code}`);
        if (run !== revisionRequest || request !== rcaWorkbenchRequest) return;
        for (const version of versions) {
          const at = version.version === 1 ? '初始版本' : formatTime(version.effectiveAt);
          history.append(cell('p', `v${version.version} · ${at} · ${version.enabled ? '启用' : '停用'} · 最少支持引用 ${version.minEvidence} · ${version.reason}`, 'evidence'));
        }
      } catch (error) { if (run === revisionRequest) history.append(cell('p', error.message, 'warning')); }
    };
    picker.addEventListener('change', () => { void showRule(); });
    void showRule();
  } catch (error) {
    if (request === rcaWorkbenchRequest) target.replaceChildren(cell('p', error.message, 'warning'));
  }
}

function assetRuntimeLabel(asset) {
  if (asset.runtime === 'etcd') return 'etcd';
  if (asset.runtime === 'redis') return 'Redis';
  if (asset.runtime === 'kingbase') return '金仓 V9';
  if (asset.runtime === 'opengauss') return 'openGauss';
  if (asset.runtime === 'dm8') return '达梦 DM8';
  if (asset.runtime === 'mysql') return 'MySQL 8.4';
  if (asset.runtime === 'mariadb') return 'MariaDB 11.4';
  if (asset.runtime === 'greatsql') return 'GreatSQL 8.0';
  if (asset.runtime === 'tidb') return 'TiDB 8.5';
  if (asset.runtime === 'mongodb') return 'MongoDB 8.0';
  if (asset.runtime === 'clickhouse') return 'ClickHouse 26.8';
  if (asset.runtime === 'doris') return 'Apache Doris 3.x';
  if (asset.runtime === 'gbase') return 'GBase 8a V9';
  if (asset.runtime === 'sqlserver') return 'SQL Server 2022';
  if (asset.runtime === 'oracle') return 'Oracle Database 19c';
  if (asset.runtime === 'oceanbase') return 'OceanBase 4.3.5';
  if (asset.runtime === 'k8s') return `K8S${asset.namespace ? ' / ' + asset.namespace : ''}`;
  return asset.runtime === 'managed' ? '托管 PG' : 'Linux';
}

function renderOverview(assets, events) {
  const focus = $('overview-events'); focus.replaceChildren();
  const open = events.slice(0, 5);
  if (!open.length) focus.append(cell('p', '当前没有待处理事件。', 'empty'));
  for (const event of open) {
    const button = cell('button', '', 'event-button event-open overview-row');
    button.append(cell('strong', event.title), cell('small', `${event.assetName} · ${formatTime(event.startedAt)}`));
    button.addEventListener('click', () => openEvent(event.id));
    focus.append(button);
  }
  const fleet = $('overview-assets'); fleet.replaceChildren();
  if (!assets.length) fleet.append(cell('p', '尚未纳管 PostgreSQL 实例。', 'empty'));
  const healthOrder = { error: 0, stale: 1, pending: 2, manual: 3, ok: 4 };
  const ordered = [...assets].sort((a, b) => healthOrder[assetHealth(a).kind] - healthOrder[assetHealth(b).kind]);
  for (const asset of ordered.slice(0, 6)) {
    const health = assetHealth(asset);
    const button = cell('button', '', `event-button overview-row health-${health.kind}`);
    button.append(cell('strong', asset.name), cell('small', `${assetRuntimeLabel(asset)} · ${health.label} · ${formatTime(asset.lastSampleAt)}`));
    button.addEventListener('click', () => { setView('assets'); void showAsset(asset.id); });
    fleet.append(button);
  }
}

async function api(path, method = 'GET', payload, signal) {
  const dutyPreferences = /^\/api\/duty-views(?:\/[0-9a-f-]{36})?$/.test(path);
  if (currentRole === 'viewer' && method !== 'GET' && path !== '/api/logout' && !dutyPreferences)
    throw new Error('只读账号不能修改监控数据。');
  if (currentRole === 'approver' && method !== 'GET' && path !== '/api/logout' && !dutyPreferences &&
      !(method === 'POST' && /^\/api\/(?:work-orders\/[0-9a-f-]+|assets\/[0-9a-f-]+\/(?:change-governance|restore-drills)\/[0-9a-f-]+)\/(approve|reject)$/.test(path)))
    throw new Error('审批账号只能审批工单和变更申请。');
  const binary = payload instanceof Blob;
  const response = await fetch(path, {
    method, signal, credentials: 'same-origin',
    headers: { ...(payload ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}), ...(method !== 'GET' && csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: binary ? payload : payload ? JSON.stringify(payload) : undefined
  });
  if (response.headers.get('X-DbSphere-Storage') === 'unavailable') showStorageAvailability(false);
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status });
  return data;
}

const sampleUUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function haHistoryLink(assetId, event) {
  const link = cell('a', '主备切换与访问入口', 'monitor-link');
  const params = new URLSearchParams({asset: assetId});
  if (event) {
    params.set('event', event.id);
    const at = Date.parse(event.startedAt);
    const end = Date.parse(event.endedAt || new Date().toISOString());
    if (Number.isFinite(at) && Number.isFinite(end)) {
      params.set('from', new Date(Math.max(at - 600000, end - 6 * 86400000)).toISOString());
      params.set('to', new Date(end + 60000).toISOString());
    }
  }
  link.href = '#ha-history?' + params;
  return link;
}

let haHistoryRequest;
async function showHAHistory(params) {
  haHistoryRequest?.abort();
  if (!params) return;
  const content = $('ha-history-content');
  const asset = params.get('asset');
  const event = params.get('event');
  if (!sampleUUID.test(asset || '') || event && !sampleUUID.test(event)) {
    content.replaceChildren(cell('p', '链接缺少有效的资产或事件 ID。', 'warning'));
    return;
  }
  const returnLink = $('ha-history-return');
  returnLink.href = event ? '#incidents?' + new URLSearchParams({event}) : '#assets?' + new URLSearchParams({asset});
  returnLink.textContent = event ? '返回同一事件' : '返回资产与实例';
  const request = new AbortController();
  haHistoryRequest = request;
  const query = new URLSearchParams();
  for (const key of ['from', 'to', 'event']) if (params.has(key)) query.set(key, params.get(key));
  content.replaceChildren(cell('p', '正在读取主备采样…', 'hint'));
  try {
    const [{asset: metadata}, history] = await Promise.all([
      api(`/api/assets/${asset}`, 'GET', undefined, request.signal),
      api(`/api/assets/${asset}/ha-history?${query}`, 'GET', undefined, request.signal)
    ]);
    if (request.signal.aborted) return;
    const roles = routingRoles;
    const replay = {caught_up: '已追平观测位点', lagging: '有待回放数据', paused: '回放暂停', stopped: '复制线程停止'};
    const scope = {local_wal: '本机已接收 WAL', sender_wal: '发送端可见链路', received_gtid: '通道已接收 GTID',
      local_native: '本机回放位点', mariadb_replication: 'MariaDB 通道超出配置延迟的时间', sqlserver_redo: '本机重做队列'};
    const changes = {gap: '采样缺口', role: '直连角色变化', node: '直连节点变化', control: '控制面变化', timeline: '时间线变化',
      replay: '复制状态变化', route: '入口探测变化', entry_configuration: '入口配置变化', read_route: '备库入口变化',
      read_entry_configuration: '备库入口配置变化', synchronous_peers: '同步副本变化',
      synchronous_policy: '同步策略变化', pooler: '连接池状态变化', semisync: '半同步状态变化', group_role: 'MGR 成员角色变化'};
    content.replaceChildren(cell('h2', metadata.name), cell('p', `${formatTime(history.from)} 至 ${formatTime(history.to)}`, 'hint'),
      cell('p', '入口落点来自只读连接。追平状态以对应的 WAL、GTID 或厂商位点为范围。事件链接仅引用该事件保存的采样。', 'hint'));
    if (history.impact) {
      const impact = history.impact;
      content.append(cell('p', `事件窗口 ${formatTime(impact.startedAt)} 至 ${formatTime(impact.endedAt || history.to)} · 原始证据覆盖 ${impact.linkedSamples}/${impact.samples} 条窗口内采样`, 'hint'));
    }
    if (!history.samples.length) {
      content.append(cell('p', '此时段缺少可查看的主备采样。', 'empty'));
      return;
    }
    if (history.truncated) content.append(cell('p', '显示时段内最近 100 条采样。', 'hint'));
    const layout = cell('div', '', 'monitor-table');
    const back = event ? 'incidents?' + new URLSearchParams({event}) : 'ha-history?' + params;
    layout.append(importTable(['时间 / 变化', '资产直连', '控制面', '入口探测', '复制进度', '证据'], history.samples.map(point => {
      const original = cell('a', '查看原始采样', 'monitor-link');
      original.href = '#sample?' + new URLSearchParams({asset, sample: point.sampleId, return: back});
      const evidence = cell('div');
      evidence.append(original);
      for (const item of point.events) {
        const link = cell('a', `${item.phase === 'recovery' ? '恢复证据' : '事件证据'} · ${item.title}`, 'monitor-link');
        link.href = '#incidents?' + new URLSearchParams({event: item.id, return: 'ha-history?' + params});
        evidence.append(cell('br'), link);
      }
      const control = [point.controller, point.groupId, point.control, point.groupRole, roles[point.controlRole],
        point.conflict && '与直连角色冲突'].filter(Boolean).join(' · ');
      const route = [point.entry, routingStatus[point.entryStatus] || point.entryStatus, point.backend,
        point.backendId, roles[point.entryRole]].filter(Boolean).join(' · ');
      const read = [point.readEntry, point.readService && `Service ${point.readService}`,
        routingStatus[point.readStatus] || point.readStatus, point.readBackend, roles[point.readRole]].filter(Boolean).join(' · ');
      const routes = cell('div');
      routes.append(cell('div', route || '无入口探测'));
      if (read) routes.append(cell('div', `备库入口 ${read}`));
      if (point.poolStatus) {
        const pool = Number.isFinite(point.poolWaiting) ? `等待客户端 ${point.poolWaiting}` : '统计缺采';
        routes.append(cell('div', `PgBouncer · ${pool}`));
      }
      const copying = [replay[point.replayState] || '缺采', scope[point.replayScope], point.timeline, point.position,
        Number.isFinite(point.replayGap) ? `${point.replayGap} ${point.replayUnit}` : '',
        Number.isInteger(point.syncPeers) ? `同步流复制副本 ${point.syncPeers}` : point.syncPolicy !== undefined ? '同步副本缺采' : '',
        point.syncPolicy !== undefined ? `同步策略 ${point.syncPolicy || '未启用'}` : '',
        point.gtidMode && `GTID ${point.gtidMode}`, point.semiSync && mysqlSemiSyncSummary(point.semiSync)].filter(Boolean).join(' · ');
      return [[formatTime(point.at), ...point.changes.map(change => changes[change])].join(' · '),
        [roles[point.role] || '角色缺采', point.node].filter(Boolean).join(' · '), control || '未采集', routes, copying, evidence];
    })));
    content.append(layout);
  } catch (error) {
    if (!request.signal.aborted) content.replaceChildren(cell('p', error.message, 'warning'));
  }
}
const samplePath = /^\/api\/assets\/([0-9a-f-]{36})\/samples\/([0-9a-f-]{36})$/;

function collectionHistoryLink(asset, label, range) {
  const link = cell('a', label, 'monitor-inline-link');
  link.href = '#collection?' + new URLSearchParams({ asset, ...range });
  return link;
}

function attachCollectionHistory(detail, assetID) {
  if (!pg18Store) return;
  const link = collectionHistoryLink(assetID, '查看采集历史');
  const heading = detail.querySelector('h3');
  if (heading) heading.after(link);
  else detail.prepend(link);
}

const mysqlFamilyNames = { mysql: 'MySQL', mariadb: 'MariaDB', greatsql: 'GreatSQL' };
const isMySQLFamily = runtime => Object.hasOwn(mysqlFamilyNames, runtime);
const engineDiagnosisNames = { ...mysqlFamilyNames, sqlserver: 'SQL Server', oracle: 'Oracle', oceanbase: 'OceanBase', tidb: 'TiDB', mongodb: 'MongoDB', clickhouse: 'ClickHouse', doris: 'Apache Doris', gbase: 'GBase 8a', redis: 'Redis', etcd: 'etcd' };

function attachEngineDiagnosis(detail, asset) {
  if (!pg18Store) return;
  const link = cell('a', `打开 ${engineDiagnosisNames[asset.runtime]} 专项诊断`, 'monitor-link');
  link.href = '#engine-diagnosis?' + new URLSearchParams({asset: asset.id});
  detail.querySelector('h3').after(link);
}

function renderEngineDiagnosisSample(engine, sample) {
  const metrics = sample.data || {};
  const interval = sample.interval || {};
  const signals = new Map((sample.signals || []).map(signal => [signal.key, signal]));
  const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2});
  const reading = (value, unit = '') => Number.isFinite(value) ? format.format(value) + unit : '未采集';
  const mib = value => reading(Number.isFinite(value) ? value / 1048576 : null, ' MiB');
  const block = cell('div', '', 'monitor-table');
  const table = (heading, columns, rows, signal) => {
    block.append(cell('h4', heading));
    if (rows?.length) block.append(importTable(columns, rows));
    else block.append(cell('p', signal?.status === 'ok' ? '本次采样无记录。' : '采集缺口。', 'hint'));
    if (signal?.status !== 'ok' && signal?.reason) block.append(cell('p', signal.reason, 'hint'));
  };
  if (engine === 'clickhouse') {
    table('节点与副本身份', ['节点', '节点 ID', '分片', '副本'], metrics.node && [[
      metrics.node, metrics.nodeId, metrics.shard || '未配置', metrics.replica || '未配置'
    ]], signals.get('clickhouseTopology'));
    table('副本队列', ['表', '副本', '活跃', '总数', '队列', '延迟（秒）', '只读'], metrics.replicas?.map(row => [
      row.table, row.name, reading(row.active), reading(row.total), reading(row.queue), reading(row.delaySeconds), row.readOnly ? '是' : '否'
    ]), signals.get('clickhouseReplication'));
    table('磁盘', ['名称', '容量', '可用'], metrics.disks?.map(row => [row.name, mib(row.sizeBytes), mib(row.freeBytes)]), signals.get('clickhouseDisks'));
    table('活跃片段', ['表', '片段', '分区', '体积'], metrics.parts?.map(row => [
      row.table, reading(row.active), reading(row.partitions), mib(row.bytes)
    ]), signals.get('clickhouseParts'));
    table('后台合并', ['表', '耗时（秒）', '进度', '片段'], metrics.merges?.map(row => [
      row.table, reading(row.seconds), reading(row.progress * 100, '%'), reading(row.parts)
    ]), signals.get('clickhouseMerges'));
    table('节点查询日志', ['完成时间', 'SQL 指纹', '耗时', '读取行'], metrics.queries?.map(row => [
      formatTime(new Date(row.atMicros / 1000)), row.digest, reading(row.durationMs, ' ms'), reading(row.readRows)
    ]), signals.get('clickhouseQueries'));
  } else if (engine === 'doris') {
    table('Doris 节点', ['地址', '组件', '版本'], metrics.node && [[
      metrics.node, metrics.role?.toUpperCase(), metrics.version || '未采集'
    ]], signals.get('server'));
    table('组件指标', ['指标', '标签', '读数'], metrics.metrics?.map(row => [
      row.name, Object.entries(row.labels || {}).map(([key, value]) => key + '=' + value).join('，') || '—', reading(row.value)
    ]), signals.get('dorisMetrics'));
    if (metrics.role === 'be') table('BE 存储', ['路径', '容量', '可用'], metrics.disks?.map(row => [
      row.path, mib(row.sizeBytes), mib(row.freeBytes)
    ]), signals.get('dorisStorage') || signals.get('dorisMetrics'));
  } else if (engine === 'gbase') {
    table('计算节点', ['节点', '地址', '状态', '数据状态'], metrics.nodes?.map(row => [
      row.name || row.id, row.address, row.state, row.dataState
    ]), signals.get('gbaseNodes'));
    if (metrics.nodesCapped) block.append(cell('p', '样本保留前 64 个节点。', 'hint'));
    table('协调节点可见会话', ['可见', '活跃'], metrics.sessions && [[
      reading(metrics.sessions.visible), reading(metrics.sessions.active)
    ]], signals.get('gbaseSessions'));
    table('当前库可见分片容量', ['分片记录', '数据占用'], metrics.capacity && [[
      reading(metrics.capacity.segmentRows), mib(metrics.capacity.dataBytes)
    ]], signals.get('gbaseCapacity'));
  } else if (engine === 'mongodb') {
    if (sample.adapterRole === 'standalone') {
      block.append(cell('p', '独立实例。副本集观测不适用。', 'hint'));
    } else {
      table('副本集观测', ['副本集', '副本集 ID', '任期', '主节点', '观测时间'], metrics.replicaSet && [[
        metrics.replicaSet, metrics.replicaId || '未采集', metrics.term || '未采集',
        metrics.primary || '未观测到', metrics.observedAt ? formatTime(metrics.observedAt) : '未采集'
      ]], signals.get('mongodbReplicaIdentity'));
      table('成员应用进度', ['成员', '角色', '心跳', '应用时间', '落后秒数'], metrics.members?.map(member => [
        member.address, member.state, member.health === 1 ? '可见' : '不可见',
        member.appliedAt ? formatTime(member.appliedAt) : '未采集', reading(member.lagSeconds)
      ]), signals.get('mongodbReplicaStatus'));
    }
    const connections = metrics.connections;
    table('连接', ['当前', '活跃', '可用'], connections && [[
      reading(connections.current), reading(connections.active), reading(connections.available)
    ]], signals.get('mongodbServerStatus'));
    const operations = metrics.operations;
    table('累计操作数', ['插入', '查询', '更新', '删除', 'getMore', '命令'], operations && [[
      reading(operations.insert), reading(operations.query), reading(operations.update),
      reading(operations.delete), reading(operations.getMore), reading(operations.command)
    ]], signals.get('mongodbServerStatus'));
    const cache = metrics.cache;
    table('WiredTiger 缓存', ['当前', '上限', '脏页', '读入页数', '写出页数'], cache && [[
      mib(cache.currentBytes), mib(cache.maxBytes), mib(cache.dirtyBytes), reading(cache.pagesRead), reading(cache.pagesWritten)
    ]], signals.get('mongodbCache') || signals.get('mongodbServerStatus'));
  } else if (engine === 'tidb') {
    table('集群登记拓扑', ['组件', '服务地址', '指标地址', '版本'], metrics.nodes?.map(row => [
      row.type, row.address, row.statusAddress || '未采集', row.version
    ]), signals.get('tidbTopology'));
    table('已观测的集群事务等待', ['等待事务', '持锁事务', '等待方 SQL 指纹'], metrics.waits?.map(row => [
      row.waiting, row.blocking, row.digest || '未采集'
    ]), signals.get('tidbWaits'));
    table('同期慢查询采样', ['时间', 'TiDB 节点', 'SQL 指纹', '耗时'], metrics.slow?.map(row => [
      formatTime(row.at), row.instance, row.digest, reading(row.seconds, ' s')
    ]), signals.get('tidbSlow'));
    table('SQL 请求统计', ['TiDB 节点', 'SQL 指纹', '执行次数', '平均耗时'], metrics.statements?.map(row => [
      row.instance, row.digest, reading(row.calls), reading(row.meanMs, ' ms')
    ]), signals.get('sqlPerformance'));
    table('PD 观测到的 TiKV 存储状态', ['存储 ID', '地址', '状态', '容量', '可用', 'Region 数', '拓扑身份'], metrics.stores?.map(row => [
      row.id, row.address, row.state, row.capacity, row.available, reading(row.regions), row.registered ? '已核对' : '待核对'
    ]), signals.get('tidbStores'));
    for (const [key, source, heading] of [
      ['tidbPD', 'metrics_schema.pd_cluster_status', '同期 PD 指标'],
      ['tidbTiKV', 'metrics_schema.tikv_store_size', '同期 TiKV 容量（字节）']
    ]) {
      table(heading, ['时间', '节点', '指标', '数值', '拓扑身份'], metrics.component?.filter(row => row.source === source).map(row => [
        formatTime(row.at), row.instance || '集群汇总', row.type, reading(row.value), row.registered ? '已核对' : '待核对'
      ]), signals.get(key));
    }
  } else if (engine === 'oceanbase') {
    table('采样范围', ['租户', '租户 ID', '数据库', '集群', '集群 ID'], metrics.tenant && [[
      metrics.tenant, metrics.tenantId, metrics.database, metrics.cluster || '未采集', metrics.clusterId || '未采集'
    ]], signals.get('server'));
    const window = metrics.requests;
    table('租户请求观测窗口', ['开始', '结束', '观测请求数', '慢请求数', '最大耗时'], window && [[
      formatTime(window.from), formatTime(window.to), reading(window.observed), reading(window.slow), reading(window.peakMicros / 1000, ' ms')
    ]], signals.get('oceanbaseRequests'));
    table('慢请求原始采样', ['节点', 'SQL 指纹', '请求时间', '耗时', '返回码'], window?.slowest?.map(row => [
      `${row.node}:${row.rpcPort}`, row.sqlId || '—', formatTime(new Date(row.atMicros / 1000)), reading(row.elapsedMicros / 1000, ' ms'), row.returnCode
    ]), signals.get('oceanbaseRequests'));
    table('同期会话', ['可见范围', '可见会话', '活动会话'], metrics.sessions && [[
      metrics.sessions.scope === 'tenant' ? '当前租户' : '当前账号可见', reading(metrics.sessions.visible), reading(metrics.sessions.active)
    ]], signals.get('oceanbaseSessions'));
    table('同期租户资源单元', ['节点', '可用区', '分配内存', '日志容量', '已用日志', '已用数据'], metrics.units?.map(row => [
      `${row.node}:${row.rpcPort}`, row.zone, mib(row.memoryBytes), mib(row.logBytes), mib(row.logUsedBytes), mib(row.dataUsedBytes)
    ]), signals.get('oceanbaseCapacity'));
    table('同期节点与租户资源单元状态', ['节点', '可用区', '资源单元状态'], metrics.nodes?.map(row => [
      `${row.node}:${row.rpcPort}`, row.zone, row.unitStatus
    ]), signals.get('oceanbaseNodes'));
    if (window?.capped || metrics.unitsCapped || metrics.nodesCapped) block.append(cell('p', '部分明细超过采样上限。', 'hint'));
    if (sample.signals?.length) table('采样来源', ['来源', '状态', '说明'], sample.signals.map(signal => [signal.source, signal.status, signal.reason || '—']));
  } else if (engine === 'oracle') {
    if (metrics.container) table('采样范围', ['服务', '数据库', '唯一名称', '实例', '容器', '容器 ID'], [[
      metrics.service, metrics.database, metrics.uniqueName, metrics.instance, metrics.container, metrics.containerId
    ]], signals.get('server'));
    table('已观测的事务锁阻塞', ['等待会话', '会话序号', '阻塞会话', '等待事件', '等待时长'], metrics.blockers?.map(row => [
      row.sessionId, row.serial, row.blockingSessionId, row.waitEvent, reading(row.waitMs, ' ms')
    ]), signals.get('lockWaits'));
    table('同期会话统计', ['总数', '活动会话', '非空闲等待'], metrics.sessions && [[
      metrics.sessions.total, metrics.sessions.active, metrics.sessions.waiting
    ]], signals.get('sessions'));
    table('同期永久表空间', ['表空间', '已用块', '容量块', '使用率'], metrics.tablespaces?.map(row => [
      row.name, reading(row.usedBlocks), reading(row.capacityBlocks), reading(row.usedPercent, '%')
    ]), signals.get('tablespaces'));
    table('同期文件 I/O 累计值', ['文件编号', '读取次数', '写入次数', '读取块', '写入块'], metrics.fileIO?.map(row => [
      row.fileId, reading(row.reads), reading(row.writes), reading(row.readBlocks), reading(row.writtenBlocks)
    ]), signals.get('fileIO'));
    if (metrics.blockersCapped || metrics.tablespacesCapped || metrics.fileIOCapped) block.append(cell('p', '部分明细超过采样上限。', 'hint'));
    if (sample.signals?.length) table('采样来源', ['来源', '状态'], sample.signals.map(signal => [signal.source, signal.status]));
  } else if (engine === 'sqlserver') {
    const availability = metrics.availability;
    if (availability?.group) block.append(cell('p', `${availability.group} · ${availability.backend} · ${availability.role}`));
    table('Always On 可用性组', ['副本', '角色', '提交模式', '同步状态', '健康状态', '待发送', '待回放'],
      availability?.replicas?.map(row => [row.server, row.role, row.commitMode, row.synchronization,
        row.suspended ? '数据移动暂停' : row.health, reading(row.logSendKb, ' KiB'), reading(row.redoKb, ' KiB')]),
      signals.get('availabilityGroup'));
    const requestRows = rows => rows?.map(row => [row.sessionId, row.requestId, row.blockingSessionId || '—',
      row.waitType || '—', reading(row.waitMs, ' ms'), reading(row.elapsedMs, ' ms')]);
    const columns = ['会话', '请求', '阻塞会话', '等待类型', '等待时长', '请求时长'];
    table('已观测的事务锁阻塞', columns, requestRows(metrics.lockWaits), signals.get('lockWaits'));
    table('同期数据库请求', columns, requestRows(metrics.requests), signals.get('requests'));
    table('同期事务日志空间', ['占用', '总量'], metrics.logSpace && [[mib(metrics.logSpace.usedBytes), mib(metrics.logSpace.totalBytes)]], signals.get('logSpace'));
    table('同期文件 I/O 累计值', ['文件', '读取量', '写入量', '读等待', '写等待'], metrics.fileIO?.map(row => [
      row.fileId, mib(row.readBytes), mib(row.writtenBytes), reading(row.readStallMs, ' ms'), reading(row.writeStallMs, ' ms')
    ]), signals.get('fileIO'));
    if (metrics.lockWaitsCapped || metrics.requestsCapped || metrics.fileIOCapped) block.append(cell('p', '部分明细超过采样上限。', 'hint'));
    if (sample.signals?.length) table('采样来源', ['来源', '状态'], sample.signals.map(signal => [signal.source, signal.status]));
  } else if (isMySQLFamily(engine)) {
    table('InnoDB 锁等待', ['等待线程', '阻塞线程', '对象', '锁模式'], metrics.lockWaits?.map(wait => [
      wait.waitingThread || '未采集', wait.blockingThread || '未采集',
      [wait.schema, wait.table].filter(Boolean).join('.') || '未采集', wait.mode || '未采集'
    ]), signals.get('lockWaits'));
    if (metrics.locksTruncated) block.append(cell('p', '原始采样只保留了部分锁等待。', 'hint'));
    table('同期活跃事务', ['线程', '连接', '事务时长'], metrics.activeTransactions?.map(row => [
      row.thread, row.session ?? '未采集', reading(row.ageMs, ' ms')
    ]), signals.get('activeTransactions'));
    table('同期累计 SQL 统计', ['指纹', '调用', '平均耗时', 'P95'], metrics.topSql?.map(row => [
      row.digest, reading(row.calls), reading(row.meanMs, ' ms'), reading(row.p95Ms, ' ms')
    ]), signals.get('sqlPerformance'));
    table('同期复制状态', ['通道', '接收线程', '应用线程', '复制落后', '延迟等待', '最近 I/O 错误码'], metrics.replication?.map(row => [
      row.name || '默认', row.receiver || '未采集', row.applier || '未采集',
      reading(row.lagSeconds, ' s'), reading(row.remainingDelaySeconds, ' s'), row.lastIoError ?? '未采集'
    ]), signals.get('replication'));
    if (engine === 'greatsql') table('组复制成员', ['成员', '地址', '状态', '角色'], metrics.groupMembers?.map(row => [
      row.id, `${row.host}:${row.port}`, row.state, row.role
    ]), signals.get('groupReplication'));
  } else if (engine === 'redis') {
    const states = {baseline_missing: '缺少窗口基线', sample_gap: '上一采样失败', process_changed: 'Redis 进程已更换',
      window_missing: '计数窗口不可用', counter_reset: '检测到计数器重置', observed: '已核对相邻采样'};
    table('内存、淘汰与观测往返', ['指标', '观测值'], [
      ['采样模式', metrics.mode || '未采集'], ['内存', mib(metrics.memoryBytes)],
      ['内存上限', metrics.maxMemoryBytes === 0 ? '未限制' : mib(metrics.maxMemoryBytes)],
      ['窗口淘汰', reading(interval.evicted, ' 次')], ['窗口命中率', reading(interval.hitPercent, '%')],
      ['窗口拒绝连接', reading(interval.rejected, ' 次')], ['窗口长度', reading(interval.seconds, ' s')],
      ['客户端 INFO 往返', reading(metrics.latencyMs, ' ms')], ['等待客户端', reading(metrics.blocked)],
      ['窗口状态', states[sample.redisWindowState] || '未采集']
    ]);
  } else {
    const health = metrics.health === true ? '通过' : metrics.health === false ? '异常' : '未采集';
    table('成员与 Raft', ['指标', '观测值'], [
      ['成员健康', health], ['采样成员', metrics.memberId || '未采集'],
      ['Leader', metrics.leaderId || (metrics.hasLeader === 0 ? '暂无 Leader' : '未采集')],
      ['提案积压', reading(metrics.proposalsPending)]
    ]);
    table('存储延迟与 API Server 同窗观测', ['来源', '窗口操作数', '平均耗时', 'P95 桶上界'], [
      ['WAL fsync', interval.wal], ['后端提交', interval.backend],
      [`Kubernetes API Server${metrics.apiContext ? ` · ${metrics.apiContext}` : ''}`, interval.kubernetes]
    ].map(([label, metric]) => [label, reading(metric?.observations), reading(metric?.meanMs, ' ms'), reading(metric?.p95UpperMs, ' ms')]));
  }
  const missing = [...signals.values()].filter(signal => signal.status !== 'ok');
  if (missing.length) table('采集缺口', ['来源', '状态', '原因'], missing.map(signal => [
    signal.source || signal.key, signal.status || '未知', signal.reason || '未记录'
  ]));
  return block;
}

async function showEngineDiagnosis(params) {
  engineDiagnosisRequest?.abort();
  engineDiagnosisRequest = null;
  if (!params) return;
  const target = $('engine-diagnosis-content');
  const id = params.get('asset');
  if (!sampleUUID.test(id || '')) {
    target.replaceChildren(cell('p', '缺少有效的资产 ID。', 'warning'));
    return;
  }
  $('engine-diagnosis-return').href = '#assets?' + new URLSearchParams({asset: id});
  const request = new AbortController();
  engineDiagnosisRequest = request;
  const range = new URLSearchParams();
  for (const key of ['from', 'to']) if (params.get(key)) range.set(key, params.get(key));
  target.replaceChildren(cell('p', '正在读取时段内的原始采样…', 'hint'));
  try {
    const [{asset}, history] = await Promise.all([
      api(`/api/assets/${id}`, 'GET', undefined, request.signal),
      api(`/api/assets/${id}/engine-diagnosis?${range}`, 'GET', undefined, request.signal)
    ]);
    if (request.signal.aborted) return;
    const engine = engineDiagnosisNames[asset.runtime];
    if (!engine) {
      target.replaceChildren(cell('p', '此资产没有可用的引擎专项诊断。', 'empty'));
      return;
    }
    const selected = history.samples.find(sample => sample.sampleId === params.get('sample')) ||
      history.samples.find(sample => sample.events.length) || history.samples[0];
    const windowRoute = new URLSearchParams({asset: id, from: history.from, to: history.to});
    const toolbar = cell('div', '', 'log-actions');
    for (const [hours, label] of [[1, '最近 1 小时'], [6, '最近 6 小时'], [24, '最近 24 小时']]) {
      const to = new Date();
      const from = new Date(to.getTime() - hours * 3600000);
      const link = cell('a', label, 'monitor-inline-link');
      link.href = '#engine-diagnosis?' + new URLSearchParams({asset: id, from: from.toISOString(), to: to.toISOString()});
      toolbar.append(link);
    }
    target.replaceChildren(cell('h2', `${asset.name} · ${engine}`), toolbar,
      cell('p', `${formatTime(history.from)} 至 ${formatTime(history.to)} · 同期指标按采样时刻对照。`, 'hint'));
    if (!selected) {
      target.append(cell('p', '此时段缺少留存采样。', 'empty'));
      return;
    }
    if (history.truncated) target.append(cell('p', '显示时段内最近 100 条采样，可缩短时间窗查看。', 'hint'));
    const picker = document.createElement('select');
    picker.setAttribute('aria-label', '选择诊断采样');
    const display = cell('section', '', 'evidence');
    const describe = sample => {
      const phases = new Set(sample.events.map(event => event.phase === 'recovery' ? '恢复证据' : '异常证据'));
      return sample.status === 'ok' ? [...phases].join(' / ') || '已采样' : '采集失败';
    };
    for (const sample of history.samples) picker.add(new Option(`${formatTime(sample.at)} · ${describe(sample)}`, sample.sampleId));
    const render = sample => {
      const back = 'engine-diagnosis?' + new URLSearchParams([...windowRoute, ['sample', sample.sampleId]]);
      display.replaceChildren(cell('h3', `${formatTime(sample.at)} · ${describe(sample)}`),
        cell('p', [sample.version, sample.role || sample.adapterRole, sample.error].filter(Boolean).join(' · '), 'hint'));
      const raw = cell('a', '查看原始采样', 'monitor-link');
      raw.href = '#sample?' + new URLSearchParams({asset: id, sample: sample.sampleId, return: back});
      display.append(raw);
      for (const event of sample.events) {
        const link = cell('a', `打开原事件 · ${event.title}`, 'monitor-link');
        link.href = '#incidents?' + new URLSearchParams({event: event.id, return: back});
        display.append(link);
      }
      if (sample.status === 'ok') display.append(renderEngineDiagnosisSample(asset.runtime, sample));
      else display.append(cell('p', '本次采集缺少引擎指标。可在原始采样查看失败记录。', 'hint'));
    };
    picker.value = selected.sampleId;
    picker.addEventListener('change', () => {
      const sample = history.samples.find(row => row.sampleId === picker.value);
      if (sample) render(sample);
    });
    target.append(picker, display);
    render(selected);
  } catch (error) {
    if (!request.signal.aborted) target.replaceChildren(cell('p', error.message, 'warning'));
  }
}

async function showCollectionHistory(params) {
  collectionHistoryRequest?.abort();
  collectionHistoryRequest = null;
  if (!params) return;
  const target = $('collection-history');
  const asset = params.get('asset');
  if (!sampleUUID.test(asset || '')) {
    target.replaceChildren(cell('p', '缺少有效的资产 ID。', 'warning'));
    return;
  }
  $('collection-return').href = '#assets?' + new URLSearchParams({ asset });
  target.replaceChildren(cell('p', '正在读取采集历史…', 'hint'));
  const request = new AbortController();
  collectionHistoryRequest = request;
  const range = new URLSearchParams();
  for (const bound of ['from', 'to']) if (params.get(bound)) range.set(bound, params.get(bound));
  try {
    const [{ asset: details }, history] = await Promise.all([
      api(`/api/assets/${asset}`, 'GET', undefined, request.signal),
      api(`/api/assets/${asset}/collection-history?${range}`, 'GET', undefined, request.signal),
    ]);
    if (request.signal.aborted) return;
    const sampleLink = (id, label) => {
      if (!sampleUUID.test(id || '')) return '—';
      const link = cell('a', label, 'monitor-inline-link');
      link.href = '#sample?' + new URLSearchParams({ asset, sample: id, return: 'collection?' + params });
      return link;
    };
    const outcomes = { running: '正在采集', ok: '采样成功', target_error: '目标采集失败',
      store_error: '监控库写入失败', execution_error: '采集器执行失败', lease_expired: '租约过期' };
    const ms = value => value == null ? '—' : `${value} ms`;
    target.replaceChildren(cell('h2', details.name),
      cell('p', `${formatTime(history.from)} 至 ${formatTime(history.to)} · 任务记录保留 ${history.retentionDays} 天`, 'hint'));
    if (history.latestSuccessfulSample) {
      const sample = history.latestSuccessfulSample;
      const fallback = cell('p', `截至窗口结束的最近成功采样 ${formatTime(sample.collectedAt)} `, 'hint');
      fallback.append(sampleLink(sample.id, '打开最近成功原始采样'));
      target.append(fallback);
    }
    if (history.nextSuccessfulSample) {
      const sample = history.nextSuccessfulSample;
      const following = cell('p', `窗口结束后首次成功采样 ${formatTime(sample.collectedAt)} `, 'hint');
      following.append(sampleLink(sample.id, '打开后续成功原始采样'));
      target.append(following);
    }
    if (!history.attempts.length) {
      target.append(cell('p', '此时段没有留存的调度记录，无法判定缺采原因。', 'empty'));
      return;
    }
    if (history.truncated) target.append(cell('p', '显示时段内最近的 200 次尝试。可从趋势图选择更短的窗口。', 'hint'));
    const table = cell('div', '', 'monitor-table');
    table.append(importTable(['计划', '领取 / 排队', '副本', '结果', '查询', '落库', '权限缺口', '完成 / 退避', '证据'], history.attempts.map(attempt => [
      formatTime(attempt.dueAt), `${formatTime(attempt.claimedAt)} · ${ms(attempt.queueMs)}`,
      `${attempt.replicaId || '未记录'}${attempt.takeover ? ` · 接管 ${attempt.previousReplicaId || '未记录副本'}` : ''}`,
      `${outcomes[attempt.outcome] || '未知'}${attempt.isolated ? ' · 隔离队列' : ''}`,
      ms(attempt.queryMs), ms(attempt.storeMs), attempt.permissionGaps ?? '未核对',
      [attempt.finishedAt, attempt.backoffUntil].filter(Boolean).map(formatTime).join(' / ') || '—',
      sampleLink(attempt.sampleId, '原始采样'),
    ])));
    target.append(table);
  } catch (error) {
    if (!request.signal.aborted) target.replaceChildren(cell('p', error.message, 'warning'));
  }
}

async function showSample(params) {
  sampleRequest?.abort();
  sampleRequest = null;
  if (!params) return;
  const details = $('sample-details'), status = $('sample-status'), download = $('sample-download');
  const asset = params.get('asset'), id = params.get('sample');
  const origin = params.get('return') || '';
  const back = $('sample-return');
  const backView = origin.split('?')[0];
  const validReturn = Object.hasOwn(views, backView) && backView !== 'sample';
  back.href = `#${validReturn ? origin : 'monitoring'}`;
  back.textContent = `返回${validReturn ? views[backView][0] : '监控工作台'}`;
  details.replaceChildren();
  download.disabled = true;
  download.onclick = null;
  if (!sampleUUID.test(asset || '') || !sampleUUID.test(id || '')) {
    status.textContent = '采样链接缺少有效的资产或采样 ID。';
    return;
  }
  const request = new AbortController();
  sampleRequest = request;
  status.textContent = '正在读取原始采样…';
  try {
    const data = await api(`/api/assets/${asset}/samples/${id}`, 'GET', undefined, request.signal);
    if (request.signal.aborted) return;
    const { sample } = data;
    const summary = document.createElement('dl');
    summary.className = 'sample-fields';
    const field = (list, key, value) => {
      const term = document.createElement('dt');
      const content = document.createElement('dd');
      term.textContent = key;
      content.textContent = value ?? '—';
      list.append(term, content);
    };
    field(summary, '采样时间', formatTime(sample.collectedAt));
    field(summary, '采集状态', { ok: '成功', error: '失败', partial: '部分成功' }[sample.status] || sample.status);
    field(summary, '资产 ID', sample.assetId);
    field(summary, '采样 ID', sample.id);
    if (sample.error) field(summary, '采集异常', sample.error);
    details.append(summary);
    const sourceNames = { collector: '采集器', remoteCollector: '站点采集与补送', diagnostics: '数据库诊断', sqlPerformance: 'SQL 性能',
      pgStorageIO: '数据库 I/O', linux: 'Linux 主机', k8s: 'Kubernetes', containerStorage: '容器与存储', backup: '备份' };
    const scalars = document.createElement('dl');
    scalars.className = 'sample-fields';
    const groups = [];
    for (const [key, value] of Object.entries(sample.metrics || {})) {
      if (value === null || typeof value !== 'object') { field(scalars, key, value); continue; }
      groups.push([sourceNames[key] || key, value]);
    }
    if (scalars.childElementCount) details.append(sampleSection('数据库与采集指标', scalars, true));
    const jsonBlock = value => {
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify(value, null, 2);
      return pre;
    };
    for (const [title, value] of groups) details.append(sampleSection(title, jsonBlock(value)));
    details.append(sampleSection('完整 JSON', jsonBlock(data)));
    status.textContent = Object.keys(sample.metrics || {}).length ? '' : '该采样没有上报指标。';
    download.disabled = false;
    download.onclick = () => { location.href = `/api/assets/${asset}/samples/${id}?download=1`; };
  } catch (error) {
    if (!request.signal.aborted) status.textContent = error.status === 404 ? '采样不存在、已到期或当前账号无权访问。' :
      error.status === 403 ? '当前账号无权查看该采样。' : `无法读取原始采样。${error.message}`;
  }
}

function sampleSection(title, content, open = false) {
  const section = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = title;
  section.open = open;
  section.append(summary, content);
  return section;
}

document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || url.searchParams.get('download') === '1') return;
  const match = samplePath.exec(url.pathname);
  if (!match || !sampleUUID.test(match[1]) || !sampleUUID.test(match[2])) return;
  event.preventDefault();
  const active = document.body.dataset.activeView;
  const origin = active === 'monitoring' ? monitoring.contextRoute() : active === 'live' ? live.route(true) : active === 'storage' ? containerStorage.contextRoute() :
    active === 'wallboard' ? wallboard.route(true) : location.hash.slice(1);
  const params = new URLSearchParams({ asset: match[1], sample: match[2], return: origin });
  location.hash = `sample?${params}`;
});

function showStorageAvailability(available) {
  longTermStoreUnavailable = !available;
  $('storage-unavailable').hidden = available;
}

async function pollStorageAvailability() {
  try {
    const ready = await fetch('/readyz', { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    if (ready.status === 404) return;
    const wasUnavailable = longTermStoreUnavailable;
    showStorageAvailability(ready.ok);
    if (ready.ok && wasUnavailable) {
      $('login-error').textContent = '';
      await boot();
    }
  } catch {
    showStorageAvailability(false);
  } finally {
    window.setTimeout(pollStorageAvailability, 5000);
  }
}

function notice(message, error = false) {
  $('notice').textContent = message;
  $('notice').className = error ? 'notice error' : 'notice';
}

function cell(tag, text, cls) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

const monitoring = window.DbSphereMonitoring.create($('monitoring-workspace'), {
  api, assetHealth, assetRuntimeLabel, formatTime, openEvent,
  canCaptureWaits: () => currentRole === 'admin',
  canRecordChanges: () => currentRole === 'admin',
  grafanaPerformance: async ({ asset, time, back, event }) => {
    if (currentRole !== 'admin' || currentOrganization) return '';
    const integrations = await api('/api/live/integrations').catch(() => null);
    return integrations?.grafana ? window.DbSphereLive.grafanaPath({ asset: asset.id, organization: asset.organizationId,
      cluster: asset.clusterName, event, from: time.from, to: time.to, section: 'waits', back }) : '';
  },
  openAssets: () => setView('assets'),
  openPlans: id => {
    setView('assets');
    showAsset(id, 'sql-plans').then(() => $('detail').scrollIntoView({ block: 'start' }))
      .catch(error => notice(error.message, true));
  },
  renderSqlPerformance, routingOverview
});

const live = window.DbSphereLive.create($('live-workspace'), { api, openEvent, formatTime, assetRuntimeLabel,
  openAsset: id => { setView('assets'); void showAsset(id); } });
const wallboard = window.DbSphereWallboard.create($('wallboard-workspace'), { api, openEvent, formatTime,
  account: () => [currentRole, currentUsername, currentOrganization] });
const logAnalysis = window.DbSphereLogAnalysis.create($('log-workspace'), { api, formatTime, notice, openEvent });
const containerStorage = window.DbSphereContainerStorage.create($('container-storage'), { api, openEvent, formatTime });
const operationsOverview = window.DbSphereOverview.create($('operations-board'), { api, openEvent, formatTime });

function showOverview(selected) {
  $('operations-board').hidden = !selected || !nativeOverview;
  $('legacy-overview').hidden = !selected || nativeOverview;
  operationsOverview.show(selected && !!currentRole, nativeOverview);
}

function grafanaBack(route) {
  return /^(?:live|monitoring|storage|incidents|wallboard)(?:\?|$)/.test(route || '') ? route : 'live';
}

function grafanaUnavailable() {
  $('grafana-frame').hidden = true;
  $('grafana-status').hidden = false;
  $('grafana-status').textContent = '观测专题暂不可用，可返回原页面继续查看。';
  $('grafana-retry').hidden = false;
}

function showGrafanaView(params) {
  const frame = $('grafana-frame');
  grafanaRequest?.abort();
  frame.hidden = true;
  if (frame.hasAttribute('src')) frame.removeAttribute('src');
  if (!params) return;
  $('grafana-back').href = '#' + grafanaBack(params.get('back'));
  const status = $('grafana-status');
  const retry = $('grafana-retry');
  retry.hidden = true;
  status.hidden = false;
  if (currentRole !== 'admin' || currentOrganization) {
    status.textContent = '平台管理员可访问观测专题。';
    return;
  }
  const path = window.DbSphereLive.grafanaFrameURL(params);
  if (!path) {
    status.textContent = '找不到此专题。';
    return;
  }
  status.textContent = '正在打开专题…';
  const request = new AbortController();
  grafanaRequest = request;
  api('/grafana/api/user', 'GET', undefined, request.signal).then(identity => {
    if (request.signal.aborted) return;
    if (!/^dbsphere-(?:local-admin|admin-[a-z0-9-]+)$/.test(identity.login || '') || identity.isGrafanaAdmin) {
      throw new Error('Grafana 会话不可用');
    }
    frame.src = path;
    frame.hidden = false;
  }).catch(() => {
    if (!request.signal.aborted) grafanaUnavailable();
  });
}

$('grafana-frame').addEventListener('load', event => {
  if (document.body.dataset.activeView !== 'grafana') return;
  const frame = event.currentTarget;
  const page = frame.contentDocument;
  const path = page?.location?.pathname;
  if (path === '/grafana/dbsphere-return') {
    const anchor = page.getElementById('dbsphere-grafana-return');
    if (anchor) location.hash = grafanaBack(anchor.hash.slice(1));
  } else if (path?.startsWith('/grafana/')) {
    if (path === '/grafana/login' || page.contentType !== 'text/html') grafanaUnavailable();
    else $('grafana-status').hidden = true;
  }
});
$('grafana-retry').addEventListener('click', () => showGrafanaView(new URLSearchParams(location.hash.split('?')[1])));

function updateRuntime(runtime) {
  workspaceData.runtime = runtime;
  const interval = Number(runtime?.collectionIntervalSeconds);
  const serverTime = Date.parse(runtime?.serverTime);
  const version = $('workspace-version');
  version.hidden = !runtime?.version;
  version.textContent = runtime?.version ? `v${runtime.version}` : '';
  version.title = version.hidden ? '' : `DbSphere ${version.textContent}`;
  if (runtime?.version) {
    const preview = runtime.version.includes('-');
    $('release-label').textContent = `V${runtime.version} · ${runtime.backend === 'go' ? 'Go' : 'Node.js'} ${preview ? '开发预览' : '正式版'}`;
    $('edition-label').textContent = preview ? '开发预览' : `V${runtime.version} 正式版`;
  }
  collectorSchedule = {
    known: runtime?.backend === 'go' && typeof runtime.collectorEnabled === 'boolean',
    enabled: runtime?.collectorEnabled === true,
    intervalMs: Number.isFinite(interval) && interval > 0 ? interval * 1000 : 60000,
    clockOffsetMs: Number.isFinite(serverTime) ? serverTime - Date.now() : 0
  };
  nativeOverview = assetServerPaging = eventServerPaging = runtime?.backend === 'go';
  document.querySelector('[data-nav="wallboard"]').hidden = !nativeOverview;
  document.querySelector('[data-nav="logs"]').hidden = !nativeOverview || currentRole !== 'admin';
  wallboard.setVersion(runtime?.version);
  showOverview(document.body.dataset.activeView === 'overview');
}

function prepareWorkspace() {
  const state = workspaceData;
  state.pending ??= (async () => {
    if (currentRole === 'admin') await loadOrganizations(false);
    if (workspaceData === state) await refresh(state.runtime);
    state.loaded = true;
  })().finally(() => { state.pending = null; });
  return state.pending;
}

async function refresh(runtimeOverride) {
  const state = workspaceData;
  const [{ assets }, { events }, { alerts }, { rules }, { silences }, { notifications }, { storage },
    { templates }, { schedules }, { runs }, audit, runtime, collector, workbench] = await Promise.all([
    api('/api/assets'), api('/api/events'), api('/api/alerts'), api('/api/alert-rules'),
    api('/api/silences'), api('/api/notifications'), viewerScoped ? Promise.resolve({ storage: { mode: 'scoped' } }) : api('/api/storage'),
    api('/api/inspection-templates'), api('/api/inspection-schedules'), api('/api/inspection-runs'),
    currentRole === 'admin' && !currentOrganization ? api('/api/admin/audit').catch(() => null) : Promise.resolve(null),
    runtimeOverride === undefined ? api('/api/version').catch(() => null) : runtimeOverride,
    currentRole === 'admin' && !currentOrganization ? api('/api/admin/collector').catch(() => null) : Promise.resolve(null),
    api('/api/alert-workbench').catch(() => null)
  ]);
  if (workspaceData !== state || !currentRole) return;
  if (runtime) updateRuntime(runtime);
  const eventOverview = eventServerPaging ? await api('/api/events/overview') :
    { openCount: events.filter(event => event.status === 'open').length,
      latestOpen: events.filter(event => event.status === 'open').slice(0, 5) };
  if (workspaceData !== state || !currentRole) return;
  $('asset-count').textContent = assets.length;
  $('healthy-label').textContent = collectorSchedule.known && !collectorSchedule.enabled ? '最近一次成功' : '采集正常';
  $('healthy-count').textContent = assets.filter(a => assetHealth(a).kind === (collectorSchedule.known && !collectorSchedule.enabled ? 'manual' : 'ok')).length;
  $('event-count').textContent = eventOverview.openCount;
  $('event-count').closest('.stat').classList.toggle('alerting', eventOverview.openCount > 0);
  allAssets = assets;
  containerStorage.setAssets(assets);
  monitoring.sync(assets.filter(asset => databaseRuntimeGroup(asset.runtime) === 'postgres'), assetServerPaging,
    [...new Map([...eventOverview.latestOpen, ...events].map(event => [event.id, event])).values()]);
  if (!nativeOverview) renderOverview(assets, eventOverview.latestOpen);
  $('asset-page-controls').hidden = !assetServerPaging;
  if (assetServerPaging) await loadAssetPage();
  else renderLegacyAssets();
  $('event-page-controls').hidden = !eventServerPaging;
  if (eventServerPaging) await loadEventPage();
  else renderLegacyEvents(events);
  renderAlerts(alerts, workbench?.incidents);
  renderSilenceOptions(assets, rules);
  renderSilences(silences, assets, rules);
  renderNotifications(notifications);
  pg18Store = storage.mode !== 'sqlite-preview';
  renderStorage(storage);
  if (currentRole === 'admin') {
    renderAdminAudit(audit?.entries);
    renderCollectorStatus(collector);
  }
  renderInspections(assets, templates, schedules, runs);
  if (!document.activeElement || !$('rule-list').contains(document.activeElement)) renderRules(rules);
  if (selectedAsset) await showAsset(selectedAsset, undefined, true);
}

function renderAdminAudit(entries, target = $('admin-audit-list')) {
  target.replaceChildren();
  if (!entries) { target.append(cell('p', '操作记录暂时不可用。', 'empty')); return; }
  if (!entries.length) { target.append(cell('p', '尚无事件写入操作。', 'empty')); return; }
  for (const item of entries) target.append(cell('p',
    `${formatTime(item.observedAt)} · ${item.actor} · ${item.method} ${item.path} · ${item.statusCode || '进行中'} · ${item.outcome}`, 'evidence'));
}

function k8sStateText(payload) {
  if (payload.status !== 'ok') return payload.reason || payload.status;
  const pod = payload.pod || {};
  const ready = (pod.conditions || []).find(condition => condition.type === 'Ready');
  const readiness = ready ? `Ready=${ready.status}${ready.reason ? ` (${ready.reason})` : ''}` : 'Ready=未知';
  const containers = (payload.containers || []).map(container =>
    `${container.name}: ${container.ready === false ? '未就绪' : container.ready === true ? '就绪' : '状态未知'}` +
    `${container.terminatedReason ? `（上次终止 ${container.terminatedReason}）` : ''}`).join('，');
  const unhealthy = (payload.events || []).filter(event => event.reason === 'Unhealthy');
  return `Pod ${pod.name || '未知'} / ${pod.phase || '未知'} / ${readiness}；${containers || '无容器状态'}` +
    `${unhealthy.length ? `；近期探针失败事件 ${unhealthy.length} 条` : ''}`;
}

function renderInspections(assets, templates, schedules, runs) {
  const assetSelect = $('inspection-asset');
  const templateSelect = $('inspection-template');
  const selectedAssetId = assetSelect.value;
  const selectedTemplateId = templateSelect.value;
  assetSelect.replaceChildren(...assets.map(asset => {
    const option = document.createElement('option'); option.value = asset.id; option.textContent = asset.name; return option;
  }));
  assetSelect.value = assets.some(asset => asset.id === selectedAssetId) ? selectedAssetId : assets[0]?.id ?? '';
  const runtime = assets.find(asset => asset.id === assetSelect.value)?.runtime;
  const available = templates.filter(template => template.scope === 'all' || template.scope === runtime);
  templateSelect.replaceChildren(...available.map(template => {
    const option = document.createElement('option'); option.value = template.id;
    option.textContent = `${template.title} · v${template.version}`; return option;
  }));
  templateSelect.value = available.some(template => template.id === selectedTemplateId)
    ? selectedTemplateId : available[0]?.id ?? '';
  const scheduleList = $('inspection-schedules'); scheduleList.replaceChildren();
  if (!schedules.length) scheduleList.append(cell('p', '尚未启用定时巡检。', 'empty'));
  for (const schedule of schedules) {
    const asset = assets.find(item => item.id === schedule.assetId);
    const template = templates.find(item => item.id === schedule.templateId);
    scheduleList.append(cell('p', `${asset?.name ?? '已删除资产'} · ${template?.title ?? schedule.templateId} · ${schedule.enabled ? '启用' : '停用'} · ${schedule.intervalMinutes} 分钟 · 下次 ${formatTime(schedule.nextDueAt)}`, 'evidence'));
  }
  const templateList = $('inspection-templates');
  if (!document.activeElement || !templateList.contains(document.activeElement)) {
    templateList.replaceChildren();
    for (const template of templates) {
      const details = document.createElement('details'); details.className = 'rule-card';
      details.append(cell('summary', `${template.title} · v${template.version} · ${template.checks.length} 项`));
      const form = document.createElement('form'); form.className = 'rule-form';
      const thresholds = new Map();
      for (const check of template.checks) {
        const input = document.createElement('input'); input.type = 'number'; input.min = '0';
        input.step = 'any'; input.value = check.threshold; input.required = true;
        const label = document.createElement('label'); label.append(cell('span', check.title), input);
        thresholds.set(check.id, input); form.append(label);
      }
      const save = cell('button', '保存模板阈值', 'small-button'); save.type = 'submit'; form.append(save);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        try {
          await api(`/api/inspection-templates/${template.id}`, 'PATCH',
            { thresholds: Object.fromEntries([...thresholds].map(([id, input]) => [id, Number(input.value)])) });
          notice(`${template.title} 已发布新版本。`); document.activeElement?.blur(); await refresh();
        } catch (error) { notice(error.message, true); }
      });
      details.append(form); templateList.append(details);
    }
  }
  const runList = $('inspection-runs'); runList.replaceChildren();
  if (!runs.length) runList.append(cell('p', '尚无巡检历史。', 'empty'));
  for (const run of runs) {
    const details = document.createElement('details'); details.className = 'rule-card';
    const asset = assets.find(item => item.id === run.assetId);
    details.append(cell('summary', `${asset?.name ?? '资产'} · ${run.templateId} v${run.templateVersion} · ${run.status === 'failed' ? '执行失败' : `风险 ${run.summary.risk} / 未知 ${run.summary.unknown} / 不适用 ${run.summary.notApplicable ?? 0}`} · ${formatTime(run.completedAt)}`));
    details.append(cell('small', `巡检 ID ${run.id} · 样本 ${run.sampleId}${run.retryOf ? ' · 重试自 ' + run.retryOf : ''}`));
    renderRelatedEventButtons(details, run.eventIds);
    if (run.error) details.append(cell('p', run.error, 'warning'));
    for (const finding of run.findings) {
      const change = finding.previousStatus && finding.previousStatus !== finding.status
        ? ` · 从 ${finding.previousStatus} 变为 ${finding.status}` : '';
      details.append(cell('p', `${finding.status} · ${finding.title} · ${finding.observed ?? '未采集'} / ${finding.threshold} · ${finding.source}${finding.reason ? ' · ' + finding.reason : ''}${change}`, 'evidence'));
    }
    const retry = cell('button', '重新巡检', 'ghost small-button write-action');
    retry.addEventListener('click', async () => {
      try { const { run: repeated } = await api(`/api/inspection-runs/${run.id}/retry`, 'POST');
        notice(repeated.status === 'failed' ? repeated.error : '重新巡检已完成。', repeated.status === 'failed'); await refresh(); }
      catch (error) { notice(error.message, true); }
    });
    const markdown = cell('button', '下载 Markdown', 'ghost small-button');
    markdown.addEventListener('click', () => { window.location.href = `/api/inspection-runs/${run.id}/report?format=md`; });
    const html = cell('button', '下载 HTML', 'ghost small-button');
    html.addEventListener('click', () => { window.location.href = `/api/inspection-runs/${run.id}/report?format=html`; });
    const actions = document.createElement('div'); actions.className = 'actions';
    actions.append(retry, markdown, html); details.append(actions); runList.append(details);
  }
}

function assetPagePath() {
  const query = new URLSearchParams({ limit: '50', runtime: $('asset-runtime').value,
    q: $('asset-search').value.trim() });
  if (assetCursors[assetPageIndex]) query.set('cursor', assetCursors[assetPageIndex]);
  return `/api/assets/page?${query}`;
}

async function loadAssetPage() {
  const request = ++assetPageRequest;
  const page = await api(assetPagePath());
  if (request !== assetPageRequest) return;
  assetCursors = assetCursors.slice(0, assetPageIndex + 1);
  if (page.nextCursor) assetCursors.push(page.nextCursor);
  renderAssets(page.assets,
    `第 ${assetPageIndex + 1} 页 · 显示 ${page.assets.length} 个资产${page.hasMore ? '，还有更多' : ''}；搜索覆盖全部纳管资产。`);
  $('asset-prev').disabled = assetPageIndex === 0;
  $('asset-next').disabled = !page.hasMore;
}

function renderLegacyAssets() {
  const query = $('asset-search').value.trim().toLocaleLowerCase('zh-CN');
  const runtime = $('asset-runtime').value;
  const filtered = allAssets.filter(asset => (runtime === 'all' || asset.runtime === runtime) &&
    (!query || [asset.id, asset.name, asset.host].some(value =>
      value.toLocaleLowerCase('zh-CN').includes(query))));
  renderAssets(filtered, `显示 ${filtered.length} / ${allAssets.length} 个资产。`);
}

function resetAssetPage() {
  if (!assetServerPaging) { renderLegacyAssets(); return; }
  assetCursors = [''];
  assetPageIndex = 0;
  clearTimeout(assetSearchTimer);
  assetSearchTimer = setTimeout(() => loadAssetPage().catch(error => notice(error.message, true)), 250);
}

function renderAssets(assets, summary = '') {
  const list = $('asset-list');
  list.replaceChildren();
  readinessSelection = new Set(assets.filter(asset => readinessSelection.has(asset.id)).map(asset => asset.id));
  $('asset-filter-summary').textContent = summary;
  if (!assets.length) { list.append(cell('p', allAssets.length ? '当前筛选没有匹配资产。' : '尚无纳管资产。', 'empty')); return; }
  for (const asset of assets) {
    const item = document.createElement('article'); item.className = 'list-item';
    const info = document.createElement('div');
    info.append(cell('strong', asset.name), cell('small', `${asset.host}:${asset.port} · ${assetRuntimeLabel(asset)}`));
    if (!asset.remoteSite && currentRole === 'admin' && !currentOrganization && $('asset-readiness-batch').open) {
      const label = cell('label', '', 'hint');
      const pick = document.createElement('input');
      pick.type = 'checkbox'; pick.value = asset.id; pick.dataset.readinessAsset = asset.name;
      pick.checked = readinessSelection.has(asset.id);
      pick.setAttribute('aria-label', `体检 ${asset.name}`);
      pick.addEventListener('change', () => {
        if (pick.checked) readinessSelection.add(asset.id);
        else readinessSelection.delete(asset.id);
      });
      label.append(pick, ' 选择体检');
      info.append(label);
    }
    const version = isMySQLFamily(asset.runtime) ? (asset.versionNum ? `${mysqlFamilyNames[asset.runtime]} ${Math.floor(asset.versionNum / 10000)}.${Math.floor(asset.versionNum / 100) % 100}.${asset.versionNum % 100}` : `${mysqlFamilyNames[asset.runtime]} 待识别`)
      : ['redis','etcd'].includes(asset.runtime) ? (asset.versionNum ? `${assetRuntimeLabel(asset)} ${Math.floor(asset.versionNum / 10000)}.${Math.floor(asset.versionNum / 100) % 100}.${asset.versionNum % 100}` : `${assetRuntimeLabel(asset)} 待识别`)
      : ['dm8','kingbase','opengauss','sqlserver','oracle','oceanbase','tidb', 'mongodb', 'clickhouse', 'doris', 'gbase'].includes(asset.runtime) ? assetRuntimeLabel(asset)
        : `PG ${asset.versionNum ? Math.floor(asset.versionNum / 10000) : '待识别'}${asset.pg14Eol ? ' · EOL' : ''}`;
    info.append(cell('small', `${version} · ${formatTime(asset.lastSampleAt)}`));
    const actions = document.createElement('div'); actions.className = 'actions';
    const health = assetHealth(asset);
    actions.append(cell('span', health.label, `pill ${health.kind}`));
    const view = cell('button', '查看', 'ghost small-button'); view.addEventListener('click', () => { setView('assets'); void showAsset(asset.id); });
    const edit = cell('button', '编辑', 'ghost small-button write-action'); edit.addEventListener('click', () => editAsset(asset));
    const check = cell('button', '采集', 'ghost small-button write-action'); check.addEventListener('click', async () => {
      try {
        const { result } = await api(`/api/assets/${asset.id}/check`, 'POST');
        const failed = result?.status === 'error';
        notice(failed ? `${asset.name} 采集失败，已记录问题事件。` : `${asset.name} 采集正常。`, failed);
        await refresh();
      }
      catch (e) { notice(e.message, true); }
    });
    const remove = cell('button', '删除', 'danger small-button write-action'); remove.addEventListener('click', async () => {
      if (!confirm(`删除资产“${asset.name}”及其采样和事件？`)) return;
      try { await api(`/api/assets/${asset.id}`, 'DELETE'); if (selectedAsset === asset.id) { selectedAsset = null; $('detail').textContent = '选择资产查看最新采样。'; } await refresh(); }
      catch (e) { notice(e.message, true); }
    });
    actions.append(view);
    if (asset.remoteSite) info.append(cell('small', `站点 ${asset.remoteSite}`));
    else actions.append(edit, check);
    actions.append(remove); item.append(info, actions); list.append(item);
  }
}

$('asset-readiness-batch').addEventListener('toggle', () => {
  if (assetServerPaging) void loadAssetPage().catch(error => notice(error.message, true));
  else renderLegacyAssets();
});

const readinessLabels = {
  connection: '数据库连接', credentialSource: 'OpenBao 凭据', tls: '会话 TLS', readOnly: '采集会话只读', connections: '连接状态',
  sessions: '数据库会话', databaseSize: '数据库容量', topSql: 'Top SQL 指纹',
  requests: '会话请求与等待', logSpace: '事务日志空间', fileIO: '文件 I/O', tablespaces: '表空间使用率',
  oceanbaseRequests: 'OceanBase 租户请求', oceanbaseSessions: 'OceanBase 会话范围', oceanbaseCapacity: 'OceanBase 租户容量',
  tidbTopology: 'TiDB 集群拓扑', tidbWaits: 'TiDB 事务等待', tidbStores: 'TiKV 存储状态',
  tidbSlow: 'TiDB 慢查询', tidbPD: 'PD 指标', tidbTiKV: 'TiKV 指标',
  mongodbServerStatus: 'MongoDB 服务器统计', mongodbCache: 'WiredTiger 缓存',
  mongodbReplicaStatus: 'MongoDB 副本集状态', mongodbReplicaIdentity: 'MongoDB 副本集身份',
  clickhouseTopology: 'ClickHouse 拓扑', clickhouseDisks: 'ClickHouse 磁盘', clickhouseParts: 'ClickHouse 活跃片段',
  clickhouseMerges: 'ClickHouse 合并', clickhouseReplication: 'ClickHouse 副本队列', clickhouseQueries: 'ClickHouse 查询日志',
  dorisMetrics: 'Doris 组件指标', dorisStorage: 'Doris BE 存储',
  gbaseNodes: 'GBase 计算节点', gbaseSessions: 'GBase 可见会话', gbaseCapacity: 'GBase 分片容量',
  oceanbaseNodes: 'OceanBase 共享节点', oceanbaseCluster: 'OceanBase 集群身份',
  server: '实例身份', redisCounters: 'Redis 原生指标', slowCommands: '慢命令', slots: '槽位状态', shards: '分片', sentinel: 'Sentinel 主节点组',
  etcdHealth: 'etcd 健康探测', etcdRaft: 'Raft 状态', etcdMembers: '成员列表', etcdMetrics: '原生指标', etcdAPIServer: 'Kubernetes API Server',
  activeWaits: '活动等待', activityQueryID: '会话 Query ID', lockWaits: '锁等待',
  instanceIO: '实例 I/O', checkpoints: '检查点', wal: 'WAL', replicationLinks: '复制链路',
  walReceiver: 'WAL 接收', replication: '复制状态', sqlPerformance: 'Top SQL 指纹',
  logicalPublications: '逻辑发布', logicalSubscriptions: '逻辑订阅', logicalApplyProgress: '逻辑应用进度',
  logicalSubscriptionErrors: '逻辑订阅错误', linux: 'Linux 主机', k8s: 'K8S Pod',
  k8sNode: 'K8S Node', k8sPVC: 'K8S PVC', containerStorage: '容器存储', pgbouncer: 'PgBouncer', patroni: 'Patroni'
};
const readinessStates = {
  ready: '本次体检通过', waiting: '等待首次采样', ok: '已验证', limited: '覆盖受限', failed: '检查失败',
  not_applicable: '此版本不适用', not_configured: '未配置', inactive: '本次未启用或无对象',
  encrypted: '已加密，身份未校验', unknown: '待核验'
};
const readinessActions = {
  check_credentials: '核对目标库账号、凭据和访问规则', check_tls: '核对证书链、CA 配置与连接主机名',
  check_openbao: '核对 OpenBao 绑定、令牌、证书及当前凭据版本',
  check_database_access: '请数据库管理员核对登录角色权限', check_endpoint: '核对端点、端口和网络可达性',
  check_sample: '查看原始采样或复检', check_tls_identity: '按部署要求核对 TLS 校验模式',
  check_read_only: '核对采集账号及只读会话配置', check_stats_permission: '请数据库管理员核对统计视图读取权限',
  check_extension: '核对目标库扩展是否可用', check_resource_source: '核对采集源配置、权限和数据新鲜度',
  check_k8s_node: '核对 Pod 调度及 Node 读取权限', check_k8s_pvc: '核对命名空间的 PVC 读取权限与卷映射'
};

function readinessPanel(report, expanded = false) {
  const panel = cell('details', '', 'settings-details');
  panel.open = expanded;
  panel.append(cell('summary', `纳管体检 · ${readinessStates[report.status] || '待核验'}`));
  if (!report.sampleId) {
    panel.append(cell('p', '完成首次采集后可查看覆盖情况。', 'hint'));
    return panel;
  }
  panel.append(cell('p', `${formatTime(report.sampledAt)} · 配置的 TLS 模式 ${report.sslMode}`, 'hint'));
  const table = cell('div', '', 'monitor-table');
  table.append(importTable(['检查项', '本次观测', '处理入口'], report.checks.map(check => [
    readinessLabels[check.key],
    (readinessStates[check.status] || check.status) + (check.previousStatus ? ` · 上次 ${readinessStates[check.previousStatus]}` : ''),
    readinessActions[check.action] || '—'
  ])));
  const actions = cell('div', '', 'actions');
  actions.append(replaySampleLink(report.assetId, report.sampleId));
  if (report.previousSampleId) {
    const prior = replaySampleLink(report.assetId, report.previousSampleId);
    prior.textContent = '上一次采样'; actions.append(prior);
  }
  const exportReport = cell('button', '导出体检 JSON', 'ghost small-button');
  exportReport.type = 'button';
  exportReport.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], {type: 'application/json'}));
    const download = document.createElement('a'); download.href = url; download.download = `dbsphere-readiness-${report.assetId}.json`;
    download.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  actions.append(exportReport);
  panel.append(table, actions);
  return panel;
}

function readinessEngineVersion(report) {
  const version = report?.versionNum;
  if (!Number.isSafeInteger(version) || version <= 0) return '待识别';
  const major = Math.floor(version / 10000), minor = Math.floor(version / 100) % 100, patch = version % 100;
  if (report.runtime === 'opengauss') return `openGauss ${major}.${minor}.${patch}`;
  if (report.runtime === 'dm8' || report.runtime === 'kingbase') return `V${major} 系列`;
  if (isMySQLFamily(report.runtime) || ['redis', 'etcd'].includes(report.runtime)) return `${major}.${minor}.${patch}`;
  if (report.product === 'highgo') return `兼容内核 ${major}.${version % 10000}`;
  return major >= 10 ? `${major}.${version % 10000}` : `${major}.${minor}.${patch}`;
}

let readinessRetry = [];
async function runAssetReadiness(selection) {
  if (selection.length < 1 || selection.length > 5) {
    notice('请选择 1 到 5 个资产。', true);
    return;
  }
  const results = $('asset-readiness-results');
  const run = $('asset-run-readiness'), retry = $('asset-retry-readiness');
  const requestSession = csrf;
  run.disabled = true; retry.disabled = true;
  results.replaceChildren(cell('p', '正在体检已选资产…', 'hint'));
  try {
    const data = await api('/api/assets/import/probe', 'POST', {ids: selection.map(asset => asset.id)});
    if (requestSession !== csrf) return;
    const groups = new Map();
    readinessRetry = [];
    for (const row of data.results) {
      const asset = selection.find(item => item.id === row.id);
      if (!asset) continue;
      const status = row.readiness?.status || 'unknown';
      if (status !== 'ready') readinessRetry.push(asset);
      const reason = row.readiness?.checks.find(check => ['failed', 'limited', 'unknown'].includes(check.status) && check.action);
      const key = readinessActions[reason?.action] || readinessStates[status];
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({asset, report: row.readiness});
    }
    results.replaceChildren();
    for (const [title, entries] of groups) {
      const group = cell('section', '', 'list');
      group.append(cell('h4', `${title} · ${entries.length}`));
      for (const {asset, report} of entries) {
        group.append(cell('strong', asset.name));
        if (report) group.append(readinessPanel(report));
        else group.append(cell('p', '复检未返回有效样本。', 'hint'));
      }
      results.append(group);
    }
    retry.hidden = !readinessRetry.length;
  } catch (error) { if (requestSession === csrf) results.replaceChildren(cell('p', error.message, 'warning')); }
  finally { run.disabled = false; retry.disabled = false; }
}
$('asset-run-readiness').addEventListener('click', () => {
  const selection = Array.from(document.querySelectorAll('[data-readiness-asset]:checked'),
    pick => ({id: pick.value, name: pick.dataset.readinessAsset}));
  void runAssetReadiness(selection);
});
$('asset-retry-readiness').addEventListener('click', () => void runAssetReadiness(readinessRetry));

async function showAsset(id, layer, background = false) {
  const detail = $('detail');
  const editing = () => detail.querySelector('[data-change-governance][open], [data-restore-drill][open]') ||
    (detail.contains(document.activeElement) && document.activeElement.closest('form'));
  if (background && editing()) return;
  const request = ++assetDetailRequest;
  const valid = () => selectedAsset === id && assetDetailRequest === request && !(background && editing());
  if (selectedAsset !== id) selectedAssetLayer = null;
  selectedAsset = id;
  const [{ asset }, { samples }, readiness] = await Promise.all([api(`/api/assets/${id}`), api(`/api/assets/${id}/samples`),
    api(`/api/assets/${id}/readiness`).catch(() => null)]);
  if (!valid()) return;
  const changePanel = () => window.DbSphereChangeGovernance.create(asset,
    new URLSearchParams(window.location.hash.split('?')[1]).get('change'), {api, role:currentRole, formatTime});
  if (['sqlserver', 'oracle', 'oceanbase', 'tidb', 'mongodb', 'clickhouse', 'doris', 'gbase'].includes(asset.runtime)) {
    const current = samples[0]?.collectedAt === asset.lastSampleAt ? samples[0] : null;
    const metrics = current?.metrics?.[asset.runtime];
    detail.replaceChildren(cell('h3', asset.name), cell('p', `${asset.host}:${asset.port}/${asset.database}`));
    attachEngineDiagnosis(detail, asset);
    if (metrics) {
      detail.append(cell('p', [metrics.version, metrics.edition || metrics.product, metrics.database].filter(Boolean).join(' · ')), renderEngineDiagnosisSample(asset.runtime, {
        data: metrics, signals: current.metrics.adapter?.signals
      }));
    } else {
      detail.append(cell('p', current?.error || '等待首次有效采样。', 'hint'));
    }
    attachCollectionHistory(detail, id);
    if (asset.runtime === 'sqlserver') {
      detail.append(haHistoryLink(id));
      const settings = await api(`/api/assets/${id}/routing`).catch(() => null);
      if (!valid()) return;
      if (settings) renderRoutingSettings(detail, asset, settings, current);
    }
    if (readiness) detail.append(readinessPanel(readiness, readiness.status === 'limited' || readiness.status === 'failed'));
    return;
  }
  if (isMySQLFamily(asset.runtime)) {
    renderMySQLAsset(detail, asset, samples);
    if (asset.runtime === 'mysql') {
      appendSiteCollection(detail, asset);
    }
    if (nativeEntryKinds[asset.runtime]) detail.append(haHistoryLink(id));
    attachEngineDiagnosis(detail, asset);
    attachCollectionHistory(detail, id);
    const settings = nativeEntryKinds[asset.runtime] ? await api(`/api/assets/${id}/routing`).catch(() => null) : null;
    if (!valid()) return;
    if (settings) renderRoutingSettings(detail, asset, settings, samples[0]?.collectedAt === asset.lastSampleAt ? samples[0] : null);
    if (readiness) detail.append(readinessPanel(readiness));
    if (nativeOverview && asset.runtime === 'mysql') detail.append(changePanel());
    return;
  }
  if (asset.runtime === 'dm8') {
    renderDM8Asset(detail, asset, samples);
    detail.append(haHistoryLink(id));
    attachCollectionHistory(detail, id);
    if (pg18Store) detail.append(assetRiskPanel(id));
    return;
  }
  if (asset.runtime === 'kingbase') {
    renderKingbaseAsset(detail, asset, samples);
    detail.append(haHistoryLink(id));
    attachCollectionHistory(detail, id);
    if (readiness) detail.append(readinessPanel(readiness, readiness.status === 'limited' || readiness.status === 'failed'));
    if (pg18Store) detail.append(assetRiskPanel(id));
    return;
  }
  if (asset.runtime === 'opengauss') {
    renderOpenGaussAsset(detail, asset, samples);
    attachCollectionHistory(detail, id);
    if (readiness) detail.append(readinessPanel(readiness, readiness.status === 'limited' || readiness.status === 'failed'));
    return;
  }
  if (asset.runtime === 'redis') {
    renderRedisAsset(detail, asset, samples);
    appendSiteCollection(detail, asset);
    attachEngineDiagnosis(detail, asset);
    attachCollectionHistory(detail, id);
    if (readiness) detail.append(readinessPanel(readiness, readiness.status === 'limited' || readiness.status === 'failed'));
    if (pg18Store) detail.append(assetRiskPanel(id));
    return;
  }
  if (asset.runtime === 'etcd') {
    renderEtcdAsset(detail, asset, samples);
    attachEngineDiagnosis(detail, asset);
    attachCollectionHistory(detail, id);
    if (readiness) detail.append(readinessPanel(readiness, readiness.status === 'limited' || readiness.status === 'failed'));
    if (pg18Store) detail.append(assetRiskPanel(id));
    return;
  }
  const [{ performance }, { entries: slowLogs }, { plans }, settings, capacity] = await Promise.all([
    api(`/api/assets/${id}/sql`), api(`/api/assets/${id}/slow-logs`), api(`/api/assets/${id}/sql-plans`),
    pg18Store || viewerScoped ? api(`/api/assets/${id}/routing`).catch(() => null) : null,
    pg18Store ? api(`/api/assets/${id}/capacity`) : null]);
  if (!valid()) return;
  const preferredLayer = layer ?? selectedAssetLayer;
  const restoreLayerFocus = detail.contains(document.activeElement) && document.activeElement.getAttribute('role') === 'tab';
  detail.replaceChildren();
  const sample = samples[0];
  const currentSample = sample?.collectedAt === asset.lastSampleAt ? sample : null;
  const adapter = currentSample?.metrics?.adapter;
  detail.append(cell('h3', asset.name));
  if (nativeOverview) {
    detail.append(changePanel());
    detail.append(window.DbSphereRestoreDrill.create(asset,
      new URLSearchParams(window.location.hash.split('?')[1]).get('drill'), {api, role:currentRole, formatTime}));
  }
  appendSiteCollection(detail, asset);
  detail.append(haHistoryLink(id));
  attachCollectionHistory(detail, id);
  const location = asset.runtime === 'k8s' ? `${asset.k8sCluster}/${asset.namespace}/${asset.pod || asset.workload || '未映射'}`
    : asset.runtime === 'managed' ? '托管 PostgreSQL · 主机与 K8S 资源信号不可用'
      : asset.linuxHost || 'Linux 主机未关联';
  detail.append(cell('p', `${asset.host}:${asset.port}/${asset.database} · ${location}`));
  if (adapter?.product === 'highgo') {
    detail.append(cell('p', adapter.profile === 'highgo-see-4.5.9' ? '数据库产品 · 瀚高安全版 4.5.9' : '数据库产品 · 瀚高数据库', 'evidence'));
    const rows = currentSample.metrics.highgoWaits || [];
    const section = cell('section', '', 'monitor-table');
    section.append(cell('h4', '瀚高会话等待与日志归因'));
    if (rows.length) section.append(importTable(['进程', '应用', '等待类别', '等待事件', '阻塞进程', 'SQL 指纹', '证据'],
      rows.map(row => [row.process, row.application || '—', row.category, row.event, (row.blockers || []).join('、') || '—',
        row.fingerprint ? cell('code', row.fingerprint.slice(0,16)) : '未采集', replaySampleLink(asset.id,currentSample.id)])));
    else section.append(cell('p', adapter.signals?.find(signal => signal.key === 'highgoWaitIdentity')?.reason || '当前样本没有活动会话等待。', 'hint'));
    detail.append(section);
  }
  if (asset.pg14Eol) detail.append(cell('p', 'PostgreSQL 14 已结束上游支持，请规划升级。', 'warning'));
  detail.append(cell('p', `PgBouncer：${asset.poolerConfigured ? '已配置只读统计连接' : '未配置统计连接'}${asset.poolerEndpoint ? ` · 应用端点 ${asset.poolerEndpoint}` : ''}`));
  detail.append(cell('p', `Patroni：${asset.patroniConfigured ? '已配置只读集群状态' : '未配置'}`));
  detail.append(cell('p', `采集状态：${assetHealth(asset).label} · ${formatTime(asset.lastSampleAt)}${asset.lastError ? ' · ' + asset.lastError : ''}`));
  if (readiness) detail.append(readinessPanel(readiness, readiness.status === 'failed' || readiness.status === 'limited'));
  else renderSignalCoverage(detail, asset, currentSample, performance);
  if (currentSample?.metrics?.rdsCloud) renderRDSCloud(detail, currentSample.metrics.rdsCloud);
  if (pg18Store) {
    const trendHead = document.createElement('div'); trendHead.className = 'obs-trend-head';
    trendHead.append(cell('h3', '采样与连接趋势'));
    const periods = document.createElement('div'); periods.className = 'obs-periods';
    const trend = document.createElement('div');
    let trendRequest = 0;
    const loadTrend = async (hours, bucketHours) => {
      const generation = ++trendRequest;
      for (const button of periods.children) button.setAttribute('aria-pressed', String(Number(button.dataset.hours) === hours));
      trend.replaceChildren(cell('p', '正在读取趋势…', 'empty'));
      const to = new Date(); const from = new Date(to.getTime() - hours * 3600 * 1000);
      try {
        const result = await api(`/api/assets/${id}/series?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}&bucketHours=${bucketHours}`);
        if (valid() && generation === trendRequest) trend.replaceChildren(
          window.DbSphereObservability.sampleTrend(result.series, hours, bucketHours, to, (from, until) =>
            collectionHistoryLink(id, `查看 ${formatTime(from)} 的缺采`, {from: from.toISOString(), to: until.toISOString()}).hash),
          window.DbSphereObservability.metricTrend(result.series, hours, bucketHours));
      } catch (error) {
        if (valid() && generation === trendRequest) trend.replaceChildren(cell('p', `趋势读取失败：${error.message}`, 'warning'));
      }
    };
    for (const [label, hours, bucketHours] of [['24 小时', 24, 1], ['7 天', 168, 6]]) {
      const button = cell('button', label, 'ghost small-button'); button.type = 'button';
      button.dataset.hours = String(hours); button.setAttribute('aria-pressed', String(hours === selectedAssetTrendHours));
      button.addEventListener('click', () => { selectedAssetTrendHours = hours; void loadTrend(hours, bucketHours); }); periods.append(button);
    }
    trendHead.append(periods); detail.append(trendHead, trend);
    void loadTrend(selectedAssetTrendHours, selectedAssetTrendHours === 168 ? 6 : 1);
    detail.append(historyTierChart(id));
    detail.append(assetRiskPanel(id));
  }
  if (currentSample?.status === 'ok' && currentSample.metrics) {
    const metrics = currentSample.metrics;
    if (metrics.privileged_role) detail.append(cell('p', '当前监控账号具有高权限。建议改用专用 pg_monitor 账号。', 'warning'));
    else if (!metrics.monitor_role) detail.append(cell('p', '当前账号未授予 pg_monitor，部分指标可能不可用。', 'warning'));
    const grid = document.createElement('div'); grid.className = 'metric-grid';
    for (const [label, value] of [['角色', metrics.role], ['监控权限', metrics.monitor_role ? 'pg_monitor' : '有限权限'], ['连接数', metrics.connections], ['提交事务累计', metrics.xact_commit], ['回滚事务累计', metrics.xact_rollback], ['数据库容量', `${(metrics.database_bytes / 1024 / 1024).toFixed(1)} MiB`], ['复制连接', metrics.replicas ?? metrics.wal_receiver ?? '未采集']]) {
      const box = document.createElement('div'); box.append(cell('span', label), cell('strong', String(value))); grid.append(box);
    }
    detail.append(grid);
    if (metrics.diagnostics) renderDiagnostics(detail, metrics.diagnostics);
  } else detail.append(cell('p', '当前配置尚无成功采样。', 'empty'));
  if (currentSample?.metrics?.backup) {
    const backup = currentSample.metrics.backup;
    const label = backup.status === 'ok'
      ? `pgBackRest ${backup.stanza} · 仓库${backup.repositoryHealthy ? '正常' : '异常'} · 最近成功备份 ${formatTime(backup.lastSuccessAt)} · 最近尝试 ${backup.lastAttemptStatus ?? '未提供'}`
      : `备份状态未知：${backup.reason ?? backup.status}`;
    const fresh = backup.lastSuccessAt && Date.now() - new Date(backup.lastSuccessAt).getTime() <= 24 * 3600000;
    detail.append(cell('p', label, backup.status === 'ok' && backup.repositoryHealthy &&
      backup.lastAttemptStatus !== 'failed' && fresh ? 'evidence' : 'warning'));
  }
  renderSqlPerformance(detail, performance);
  renderSlowLogs(detail, asset, slowLogs);
  renderSqlPlans(detail, asset, plans);
  if (currentSample?.metrics?.k8s) {
    const k8s = currentSample.metrics.k8s;
    const heading = cell('h3', 'Kubernetes 运行状态'); heading.id = 'k8s-detail'; detail.append(heading);
    if (k8s.status === 'ok') {
      detail.append(cell('p', `Pod ${k8s.pod.name} · ${k8s.pod.phase || '未知'} · Node ${k8s.pod.node || '未映射'}`));
      if (k8s.podMapping) detail.append(cell('p', `Workload ${k8s.podMapping.workload} · Pod ${k8s.podMapping.resolved}${k8s.workload?.uid ? ` · Workload UID ${k8s.workload.uid}` : ''}`, 'hint'));
      for (const service of k8s.services || []) detail.append(cell('p', `Service ${service.name} · 端口 ${(service.ports || []).join(', ') || '未知'}`));
      if (k8s.servicesError) detail.append(cell('p', `Service 关联未完整采集：${k8s.servicesError}`, 'warning'));
      if (k8s.pod.reason) detail.append(cell('p', `Pod 原因：${k8s.pod.reason}${k8s.pod.message ? ' · ' + k8s.pod.message : ''}`, 'warning'));
      for (const condition of k8s.pod.conditions || []) if (condition.status !== 'True') detail.append(cell('p', `${condition.type}=${condition.status} · ${condition.reason || '未知原因'}${condition.message ? ' · ' + condition.message : ''}`, 'warning'));
      for (const container of k8s.containers) detail.append(cell('p', `${container.name} · 重启 ${container.restartCount} 次${container.terminatedReason ? ' · 最近终止：' + container.terminatedReason : ''}`, container.terminatedReason === 'OOMKilled' ? 'warning' : ''));
      for (const pvc of k8s.pvcs) {
        detail.append(cell('p', `PVC ${pvc.name} · ${pvc.phase || pvc.error || '未知'} · 申请 ${pvc.requested || '未知'} / 容量 ${pvc.capacity || '未知'}`));
        if (pvc.volume) detail.append(cell('p', `PV ${pvc.volume.name} · ${pvc.volume.phase || '状态未知'}`));
        if (pvc.volumeError) detail.append(cell('p', `PV 未采集：${pvc.volumeError}`, 'warning'));
        if (pvc.usage?.status === 'ok') detail.append(cell('p', `PVC 实际已用 ${(pvc.usage.usedBytes / 1024 / 1024 / 1024).toFixed(2)} GiB · ${pvc.usage.source}`));
        else detail.append(cell('p', `PVC 实际用量未采集：${pvc.usage?.reason || '未知原因'}`, 'warning'));
      }
      if (k8s.node) detail.append(cell('p', `Node ${k8s.node.name} · ${k8s.node.conditions.map(c => `${c.type}=${c.status}`).join('，') || '状态未知'}`));
      else if (k8s.nodeError) detail.append(cell('p', `Node 状态未采集：${k8s.nodeError}`, 'warning'));
      for (const service of k8s.services || []) detail.append(cell('p', `Service ${service.name} · 端口 ${service.ports.join('、')}`));
      if (k8s.servicesError) detail.append(cell('p', `Service 未采集：${k8s.servicesError}`, 'warning'));
      if (k8s.resourceMetrics) {
        detail.append(cell('p', `资源来源 ${k8s.resourceMetrics.source} · ${formatTime(k8s.resourceMetrics.observedAt)}`));
        for (const container of k8s.resourceMetrics.containers) detail.append(cell('p', `${container.name}：CPU ${container.cpu || '未知'}，内存 ${container.memory || '未知'}`));
        if (k8s.resourceMetrics.node) detail.append(cell('p', `Node 使用量：CPU ${k8s.resourceMetrics.node.cpu || '未知'}，内存 ${k8s.resourceMetrics.node.memory || '未知'}`));
      }
      if (k8s.resourceMetricsError) detail.append(cell('p', `K8S 资源使用量未采集：${k8s.resourceMetricsError}`, 'warning'));
      if (k8s.nodeMetricsError) detail.append(cell('p', `Node 资源使用量未采集：${k8s.nodeMetricsError}`, 'warning'));
      for (const event of k8s.events) detail.append(cell('p', `${formatTime(event.at)} · ${event.reason || 'Event'} · ${event.message || ''}`, 'evidence'));
      if (k8s.eventsError) detail.append(cell('p', `K8S Event 未采集：${k8s.eventsError}`, 'warning'));
    } else detail.append(cell('p', `K8S 未采集：${k8s.reason || k8s.status}`, 'warning'));
  }
  if (currentSample?.metrics?.linux) {
    const linux = currentSample.metrics.linux;
    const heading = cell('h3', 'Linux 主机资源'); heading.id = 'linux-detail'; detail.append(heading);
    if (linux.status === 'ok') {
      detail.append(cell('p', `来源 ${linux.source} · CPU 已用 ${linux.cpu.usedPercent ?? '待下次采样'}% · 内存已用 ${linux.memory.usedPercent ?? '未知'}% · 1 分钟负载 ${linux.cpu.load1 ?? '未知'}`));
      for (const fs of linux.filesystems) detail.append(cell('p', `${fs.mountpoint}: ${fs.usedPercent}% 已用 · ${(fs.sizeBytes / 1024 / 1024 / 1024).toFixed(1)} GiB`));
      detail.append(cell('p', `磁盘累计读取 ${(linux.disk.readBytesTotal / 1024 / 1024).toFixed(1)} MiB，写入 ${(linux.disk.writtenBytesTotal / 1024 / 1024).toFixed(1)} MiB；网络累计接收 ${(linux.network.receiveBytesTotal / 1024 / 1024).toFixed(1)} MiB，发送 ${(linux.network.transmitBytesTotal / 1024 / 1024).toFixed(1)} MiB`));
      if (linux.disk.readBytesPerSecond != null) {
        const speed = value => value == null ? '未知' : `${(value / 1024 / 1024).toFixed(2)} MiB/s`;
        detail.append(cell('p', `磁盘读 ${speed(linux.disk.readBytesPerSecond)} · 写 ${speed(linux.disk.writtenBytesPerSecond)}；网络收 ${speed(linux.network.receiveBytesPerSecond)} · 发 ${speed(linux.network.transmitBytesPerSecond)}`));
      }
    } else detail.append(cell('p', `Linux 未采集：${linux.reason || linux.status}`, 'warning'));
  }
  if (currentSample?.metrics?.pgbouncer) {
    const pooler = currentSample.metrics.pgbouncer;
    const heading = cell('h3', 'PgBouncer 连接池'); heading.id = 'pooler-detail'; detail.append(heading);
    if (pooler.status === 'ok') {
      for (const entry of pooler.pools) detail.append(cell('p', `${entry.user} · 客户端活跃 ${entry.clientActive} / 等待 ${entry.clientWaiting} · 服务端活跃 ${entry.serverActive} / 空闲 ${entry.serverIdle} · 最久等待 ${entry.maxWaitSeconds.toFixed(2)} 秒`));
      for (const entry of pooler.stats) detail.append(cell('p', `累计事务 ${entry.transactionsTotal} · 累计查询 ${entry.queriesTotal} · 平均查询 ${entry.avgQueryMicroseconds} μs`));
    } else detail.append(cell('p', `PgBouncer 未采集：${pooler.reason || pooler.status}`, 'warning'));
  }
  if (currentSample?.metrics?.patroni) {
    const patroni = currentSample.metrics.patroni;
    const heading = cell('h3', 'Patroni 集群拓扑'); heading.id = 'patroni-detail'; detail.append(heading);
    if (patroni.status === 'ok') {
      detail.append(cell('p', `来源 ${patroni.source} · leader ${patroni.leaderCount} 个 · 其他成员 ${patroni.replicaCount} 个 · 维护模式 ${patroni.paused ? '开启' : '关闭'}`,
        patroni.leaderCount === 1 ? 'evidence' : 'warning'));
      for (const member of patroni.members || []) detail.append(cell('p',
        `${member.name} · ${member.role} · ${member.state} · ${member.host}:${member.port} · timeline ${member.timeline}${member.replayLagBytes == null ? '' : ` · 回放延迟 ${member.replayLagBytes} 字节`}`,
        'evidence'));
    } else detail.append(cell('p', `Patroni 未采集：${patroni.reason || patroni.status}`, 'warning'));
  }
  if (settings) renderRoutingSettings(detail, asset, settings, currentSample);
  if (capacity) {
    const { forecast } = capacity;
    const heading = cell('h3', '数据库容量趋势'); heading.id = 'capacity-detail'; detail.append(heading);
    if (forecast.status === 'estimate') {
      const gib = value => `${(value / 1024 ** 3).toFixed(2)} GiB`;
      detail.append(cell('p', `最近 ${forecast.observedDays.toFixed(0)} 天、${forecast.points.length} 个每日样本；当前 ${gib(forecast.latestBytes)}，每日增长约 ${gib(forecast.dailyGrowthBytes)}，30 天后约 ${gib(forecast.projected30DayBytes)}。置信度 ${forecast.confidence}；${forecast.method}。`, 'evidence'));
      detail.append(cell('small', `最新样本 ${forecast.latestSampleId}；估计不代表磁盘剩余空间或备份可恢复性。`));
    } else detail.append(cell('p', `容量预测暂不可用：${forecast.reason}`, 'empty'));
  }
  organizeAssetLayers(detail, asset, preferredLayer, restoreLayerFocus);
}

function appendSiteCollection(detail, asset) {
  if (!asset.remoteSite) return;
  const backlog = asset.remoteBacklog == null ? '待上报' : `${asset.remoteBacklog} 条`;
  const summary = cell('p', `采集站点 ${asset.remoteSite} · 最后上报 ${formatTime(asset.remoteReceivedAt)} · 待补送 ${backlog}`, 'hint');
  summary.dataset.siteCollection = '';
  detail.append(summary);
}

const nativeEntryKinds = {mysql: 'mysql_entry', mariadb: 'mariadb_entry', greatsql: 'greatsql_entry', sqlserver: 'sqlserver_listener'};
const routingKinds = {pgbouncer: 'PgBouncer', haproxy: 'HAProxy', k8s_service: 'Kubernetes Service',
  mysql_entry: 'MySQL 写入口', mariadb_entry: 'MariaDB 写入口', greatsql_entry: 'GreatSQL MGR 写入口', sqlserver_listener: 'SQL Server 可用性组监听器'};
const routingRoles = {primary: '主库', standby: '备库', writable: '可写角色', read_only: '只读角色'};
const routingStatus = {
  ok: '入口可用', misrouted: '入口转发错位', pool_exhausted: '连接池占满，客户端排队',
  ready_pod_entry_unreachable: 'Pod 已就绪，Service 入口不可达', unreachable: '入口不可达',
  dns_error: '入口 DNS 解析失败', timeout: '入口探测超时', postgres_rejected: 'PostgreSQL 拒绝连接或探测',
  mysql_rejected: 'MySQL 拒绝连接或探测',
  sqlserver_rejected: 'SQL Server 拒绝连接或探测',
  connection_error: '入口握手失败', backend_unknown: '后端身份待核对',
  configuration_error: '探测配置有误', cancelled: '探测取消'
};

function routingOverview(assetId, route, sampleId) {
  const body = cell('div', '', 'routing-overview');
  body.append(cell('p', `${routingKinds[route.kind]} · ${route.entry} · ${routingStatus[route.status] ?? route.status}`,
    route.status === 'ok' ? 'evidence' : 'warning'));
  const renderedRole = role => routingRoles[role] ?? '未知';
  const probe = route.probe ?? {};
  body.append(cell('p', [`入口后端 ${probe.backend || '未识别'}`, renderedRole(probe.role), probe.serverUuid, probe.serverId && `server_id ${probe.serverId}`,
    probe.database && `库 ${probe.database}`, probe.groupId, probe.groupState, probe.groupRole,
    probe.durationMs != null && `${probe.durationMs} ms`].filter(Boolean).join(' · ')));
  if (route.readEntry) {
    const read = route.readProbe || {};
    body.append(cell('p', `备库入口 ${route.readEntry} · ${routingStatus[route.readStatus] || route.readStatus} · ${read.backend || '后端待核对'} · ${renderedRole(read.role)}`,
      route.readStatus === 'ok' ? 'evidence' : 'warning'));
  }
  if (route.direct) body.append(cell('p', `资产直连 ${route.direct.backend} · ${renderedRole(route.direct.role)}`));
  if (route.expectedRole) body.append(cell('p', `期望角色 ${renderedRole(route.expectedRole)}`));
  if (probe.sqlState) body.append(cell('p', `SQLSTATE ${probe.sqlState}`, 'hint'));
  if (route.pooler) {
    body.append(cell('h4', 'PgBouncer 连接池'));
    for (const pool of route.pooler.pools ?? []) {
      body.append(cell('p', `${pool.user} · 排队 ${pool.clientWaiting} · 后端活跃 ${pool.serverActive} · 空闲 ${pool.serverIdle}`));
    }
    if (route.pooler.route) body.append(cell('p', `配置后端 ${route.pooler.route.host || '未知'}:${route.pooler.route.port || '未知'}`, 'hint'));
  }
  if (route.haproxy) {
    const stats = route.haproxy;
    body.append(cell('h4', `HAProxy 后端 ${stats.backend}`));
    if (stats.status !== 'ok') body.append(cell('p',
      stats.status === 'backend_missing' ? '统计中没有指定后端。' : '统计暂不可读。', 'hint'));
    for (const row of stats.rows ?? []) {
      body.append(cell('p', [row.name, row.addr, row.status, row.qcur == null ? '' : `当前队列 ${row.qcur}`,
        row.qmax == null ? '' : `峰值队列 ${row.qmax}`, row.check_status].filter(Boolean).join(' · ')));
    }
  }
  if (route.service) {
    const service = route.service;
    body.append(cell('h4', `Kubernetes Service ${service.namespace}/${service.name}`));
    body.append(cell('p', `Service ${service.portMapping.port} → targetPort ${service.portMapping.targetPort} · Pod ${service.pod} ${service.podReady ? '已就绪' : '就绪待确认'}`));
    body.append(cell('p', `EndpointSlice ${Object.keys(service.slices || {}).join('、') || '未找到该 Pod 的切片'} · Pod UID ${service.podUid || '未核对'}`, 'hint'));
  }
  const sources = [probe.source, route.direct?.source, route.pooler?.source, route.haproxy?.source, route.service?.source].filter(Boolean);
  const caption = cell('p', `${formatTime(probe.observedAt)} · ${sources.join(' · ')} · `, 'hint');
  caption.append(replaySampleLink(assetId, sampleId));
  body.append(caption);
  return body;
}

function renderRoutingSettings(detail, asset, settings, sample) {
  const heading = cell('h3', '代理与访问入口'); heading.id = 'routing-detail';
  detail.append(heading);
  const route = sample?.metrics?.routing;
  if (settings.kind && route?.entry === settings.entry && route.kind === settings.kind &&
      route.expectedRole === settings.expectedRole && route.matchDirect === settings.matchDirect &&
      (route.readEntry || '') === (settings.readEntry || ''))
    detail.append(routingOverview(asset.id, route, sample.id));
  else detail.append(cell('p', settings.kind ? '等待新配置的首次采样。' : '尚未配置入口探测。', 'hint'));
  if (currentRole !== 'admin') return;
  const config = cell('details', '', 'settings-details');
  config.append(cell('summary', '配置只读入口探测'));
  const form = cell('form', '', 'form-grid routing-form');
  const field = (name, control) => {
    const label = cell('label', name);
    control.setAttribute('aria-label', name);
    label.append(control);
    form.append(label);
  };
  const select = (choices, value) => {
    const control = document.createElement('select');
    for (const [key, label] of choices) {
      const option = cell('option', label); option.value = key; control.append(option);
    }
    control.value = value;
    return control;
  };
  const input = (value, placeholder, type = 'text') => {
    const control = document.createElement('input');
    control.type = type; control.value = value; control.placeholder = placeholder;
    return control;
  };
  const native = nativeEntryKinds[asset.runtime];
  const kinds = Object.entries(routingKinds).filter(([kind]) => native ? kind === native :
    !Object.values(nativeEntryKinds).includes(kind) && (kind !== 'k8s_service' || asset.runtime === 'k8s'));
  const kind = select([['', '关闭'], ...kinds], settings.kind);
  const entry = input(settings.entry, {mysql:'mysql-router.example:3306', mariadb:'mariadb.example:3306',
    sqlserver:'ag-listener.example:1433'}[asset.runtime] || 'db-service.namespace.svc.cluster.local:5432');
  const read = input(settings.readEntry || '', '可选，连接应返回备库');
  const primary = asset.runtime === 'sqlserver';
  const role = select(native ? (primary ? [['primary', '主副本']] : [['writable', '可写角色']]) : [['', '仅观察'], ['primary', '主库'], ['standby', '备库']],
    native ? (primary ? 'primary' : 'writable') : settings.expectedRole);
  const match = input('', '', 'checkbox'); match.checked = settings.matchDirect;
  const backend = input(settings.haproxyBackend, '例如 postgres-primary');
  const stats = input('', settings.statsConfigured ? '已设置，留空保留' : 'HAProxy 只读统计地址', 'password');
  stats.autocomplete = 'new-password';
  field('入口类型', kind); field('入口主机与端口', entry); field('期望角色', role);
  field('备库入口主机与端口', read);
  field('要求入口与资产直连命中同一后端', match);
  field('HAProxy 后端名称', backend); field('HAProxy CSV 统计地址', stats);
  const updateFields = () => {
    for (const control of [entry, read, role, match]) control.parentElement.hidden = !kind.value;
    if (native) read.parentElement.hidden = true;
    for (const control of [backend, stats]) control.parentElement.hidden = kind.value !== 'haproxy';
    entry.required = Boolean(kind.value);
  };
  updateFields();
  kind.addEventListener('change', updateFields);
  const submit = cell('button', '保存入口配置'); submit.type = 'submit'; form.append(submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await api(`/api/assets/${asset.id}/routing`, 'PATCH', {
        kind: kind.value, entry: entry.value, readEntry: read.value, expectedRole: role.value, matchDirect: match.checked,
        haproxyBackend: kind.value === 'haproxy' ? backend.value : '',
        haproxyStatsUrl: kind.value === 'haproxy' ? stats.value : ''
      });
      notice('入口配置已保存，下一次采样生效。');
      if (selectedAsset === asset.id) await showAsset(asset.id, 'routing-detail');
    } catch (error) {
      notice(error.message, true);
    } finally { submit.disabled = false; }
  });
  config.append(form); detail.append(config);
}

function renderSignalCoverage(target, asset, sample, performance) {
  const metrics = sample?.metrics || {};
  const diagnostics = Object.values(metrics.diagnostics || {});
  const available = diagnostics.filter(item => item?.status === 'ok').length;
  const rows = [
    ['数据库连接与基础指标', metrics.collector?.pgStatus === 'ok' ? '已采集' : sample ? '采集失败' : '待首采'],
    ['数据库深度诊断', diagnostics.length ? `${available}/${diagnostics.length} 项已采集${available < diagnostics.length ? '；其余信号缺失' : ''}` : '未采集'],
    ['Top SQL', performance?.status === 'ok'
      ? (performance.sampleId === sample?.id ? '已采集' : '仅有历史样本；本次未采集')
      : `未采集：${performance?.reason || '未启用或无权限'}`],
    [asset.runtime === 'k8s' ? 'K8S Pod / Node / PVC' : 'Linux 主机资源',
      asset.runtime === 'managed' ? '不适用：托管模式无主机或 K8S API 信号'
        : asset.runtime === 'k8s' ? (metrics.k8s?.status === 'ok' ? '已采集' : `未采集：${metrics.k8s?.reason || '待检查映射与权限'}`)
          : metrics.linux?.status === 'ok' ? '已采集' : `未采集：${metrics.linux?.reason || '未配置 node_exporter'}`],
    ['PgBouncer', asset.poolerConfigured ? (metrics.pgbouncer?.status === 'ok' ? '已采集' : `未采集：${metrics.pgbouncer?.reason || '连接或权限待检查'}`) : asset.poolerEndpoint ? '仅配置应用端点，未接入统计采集' : '未接入'],
    ['Patroni', asset.patroniConfigured ? (metrics.patroni?.status === 'ok' ? '已采集' : `未采集：${metrics.patroni?.reason || '端点待检查'}`) : '未接入']
  ];
  const adapter = metrics.adapter;
  if (asset.runtime === 'managed' && adapter?.engine === 'postgresql') {
    const transport = adapter.transport;
    const rds = adapter.profile === 'aws-rds-postgresql';
    const provider = adapter.providerStatus === 'provider_signals_observed' ? '已观测到厂商特征' : '厂商特征待核验';
    rows.push(
      ['采集适配器', rds ? `AWS RDS for PostgreSQL · ${provider}` : '通用托管 PostgreSQL'],
      ['采集会话', `${transport.verified ? '证书与主机名已验证' : transport.encrypted ? '已加密，身份未验证' : '未启用 TLS'}${transport.protocol ? ` · ${transport.protocol}` : ''} · ${transport.readOnly ? '只读' : '只读状态异常'}`],
      ['数据库角色', adapter.role === 'standby' ? '只读副本' : '主库']
    );
  }
  const panel = document.createElement('details'); panel.className = 'settings-details';
  panel.append(cell('summary', `采集能力与缺口 · ${assetHealth(asset).label}`));
  const list = document.createElement('div'); list.className = 'diagnostic-list';
  for (const [label, status] of rows) {
    const row = document.createElement('div'); row.append(cell('strong', label), cell('span', status)); list.append(row);
  }
  panel.append(list);
  const compatibility = metrics.pgCompatibility;
  if (compatibility?.signals?.length) {
    const labels = { activeWaits: '活动等待', activityQueryID: '等待会话 SQL 指纹', instanceIO: '实例 I/O', checkpoints: '检查点', wal: 'WAL',
      replicationLinks: '复制链路', walReceiver: 'WAL 接收', sqlPerformance: 'Top SQL 指纹',
      logicalPublications: '逻辑发布', logicalSubscriptions: '逻辑订阅', logicalApplyProgress: '逻辑应用进度',
      logicalSubscriptionErrors: '逻辑订阅错误' };
    const statuses = { ok: '已采集', unavailable: '采集失败', not_configured: '当前数据库未安装扩展',
      not_supported: '此版本无对应视图', limited_permissions: '权限受限', inactive: '当前无活动接收器' };
    const signals = cell('div', '', 'diagnostic-list');
    for (const signal of compatibility.signals) {
      const status = statuses[signal.status] || '未知';
      const permissionReason = signal.reason?.endsWith('SQLSTATE 42501')
        ? ' · 读取视图被拒绝（SQLSTATE 42501）' : ' · 需可用的 pg_read_all_stats 权限';
      const reason = signal.status === 'limited_permissions' ? permissionReason
        : signal.status === 'unavailable' && signal.reason ? ` · ${signal.reason}` : '';
      const row = cell('div', '');
      row.append(cell('strong', labels[signal.key] || signal.key), cell('span', `${signal.source} · ${status}${reason}`));
      signals.append(row);
    }
    const kernel = metrics.adapter?.product === 'highgo' ? '瀚高数据库 · PostgreSQL 兼容内核' : 'PostgreSQL';
    panel.append(cell('h4', `${kernel} ${compatibility.major} 版本能力${compatibility.lifecycle === 'upstream_eol' ? ' · 上游已停止支持' : ''}`), signals);
  }
  target.append(panel);
}

function rdsCloudStatus(status) {
  return {
    ok: '已采集', partial: '部分指标缺采或延迟', missing: '缺采', limited_permissions: '权限受限',
    rate_limited: 'API 限频', credentials_unavailable: 'AWS 凭据不可用', identity_mismatch: '实例映射待核对', unavailable: 'API 采集失败'
  }[status] || '未知';
}

function renderRDSCloud(target, cloud) {
  const panel = document.createElement('details');
  panel.className = 'settings-details';
  panel.append(cell('summary', `AWS RDS CloudWatch · ${rdsCloudStatus(cloud.status)}`));
  panel.append(cell('p', [cloud.region, cloud.instanceId, cloud.identityVerified ? 'RDS 端点已核对' : 'RDS 端点待核对',
    `AWS/RDS · ${cloud.periodSeconds} 秒周期`].join(' · ')));
  if (cloud.databaseAt && cloud.latestAt) {
    panel.append(cell('p', `数据库采样 ${formatTime(cloud.databaseAt)} · 最近云指标 ${formatTime(cloud.latestAt)} · 相差 ${cloud.offsetSeconds} 秒`));
  }
  const rows = cell('div', '', 'diagnostic-list');
  for (const metric of cloud.metrics || []) {
    const point = metric.points?.[metric.points.length - 1];
    const row = cell('div');
    row.append(cell('strong', metric.name), cell('span', [rdsCloudStatus(metric.status),
      point ? `${point.value} ${metric.unit} · ${formatTime(point.at)}` : ''].filter(Boolean).join(' · ')));
    rows.append(row);
  }
  panel.append(rows);
  target.append(panel);
}

function renderDM8Asset(detail, asset, samples) {
  detail.replaceChildren(cell('h3', asset.name), cell('p', `达梦 DM8 · ${asset.host}:${asset.port}`),
    cell('p', [assetHealth(asset).label, formatTime(asset.lastSampleAt), asset.lastError].filter(Boolean).join(' · '), 'hint'));
  const event = recentEvents.find(item => item.assetId === asset.id && item.kind === 'dm8_lock_wait');
  if (event) {
    const link = cell('a', '打开达梦锁等待事件', 'monitor-link');
    link.href = '#incidents?' + new URLSearchParams({event: event.id});
    detail.append(link);
  }
  const origin = samples[0];
  const data = origin?.status === 'ok' && origin.collectedAt === asset.lastSampleAt ? origin.metrics?.dm8 : null;
  if (!data) {
    detail.append(cell('p', '当前还没有成功的达梦采样。请核对探针和监控权限。', 'empty'));
    return;
  }
  const numeric = value => Number.isFinite(value) ? new Intl.NumberFormat('zh-CN').format(value) : '未采集';
  const size = bytes => Number.isFinite(bytes) ? numeric(bytes / 1048576) + ' MiB' : '未采集';
  const available = name => data.signals.some(signal => signal.key === name && signal.status === 'ok');
  const mode = {NORMAL:'单实例', PRIMARY:'主库', STANDBY:'备库'};
  const tiles = cell('div', '', 'metric-grid');
  for (const [label, value] of [['运行模式', mode[data.mode] || data.mode], ['实例状态', data.status],
    ['会话', numeric(data.sessions)], ['活动会话', numeric(data.activeSessions)], ['事务', numeric(data.transactions)],
    ['锁等待', available('lockWaits') ? numeric(data.waits.length) + (data.waitsTruncated ? '+' : '') : '未采集']]) {
    const tile = cell('div');
    tile.append(cell('span', label), cell('strong', value));
    tiles.append(tile);
  }
  detail.append(tiles, cell('small', [data.version, data.build && '构建 ' + data.build, data.startedAt && '启动 ' + data.startedAt].filter(Boolean).join(' · '), 'hint'));
  if (currentRole === 'admin' && !currentOrganization) {
    const grafana = cell('a', '打开达梦 Grafana 专题', 'monitor-link');
    grafana.href = window.DbSphereLive.grafanaPath({section:'dm8', asset:asset.id, organization:asset.organizationId,
      cluster:asset.clusterName, engine:'dm8', event:event?.id,
      back:'live?'+new URLSearchParams({engine:'dm8', asset:asset.id}), from:Date.now()-3600000, to:Date.now()});
    void api('/api/live/integrations').then(state => {
      if (selectedAsset === asset.id && state.grafana && tiles.isConnected) tiles.after(grafana);
    }).catch(() => {});
  }
  const table = (heading, columns, rows) => {
    const panel = cell('section', '', 'evidence monitor-table');
    panel.append(cell('h4', heading));
    if (rows.length) panel.append(importTable(columns, rows));
    else panel.append(cell('p', '无可显示记录', 'hint'));
    detail.append(panel);
  };
  renderNativeHA(detail, asset, samples, 'dm8', data.ha);
  if (data.waits.length) table('事务锁阻塞链', ['等待会话', '阻塞会话', '等待事务', '持锁事务', '等待 ms'],
    data.waits.map(wait => [wait.waitingSession || '未知', wait.blockingSession || '未知', wait.waitingTransaction, wait.blockingTransaction, numeric(wait.waitMs)]));
  table('表空间与数据文件', ['表空间', '文件 ID', '已分配', '已用', '利用率'], data.files.map(file => [
    file.tablespace, file.id, size(file.allocatedBytes), size(file.allocatedBytes - file.freeBytes),
    file.allocatedBytes ? numeric((1 - file.freeBytes / file.allocatedBytes) * 100) + '%' : '未知'
  ]));
  if (data.filesTruncated) detail.append(cell('p', '当前展示前 64 个数据文件。', 'hint'));
  if (data.waitTotals?.length) table('实例原生等待累计', ['等待事件', '次数', '等待毫秒'],
    data.waitTotals.map(row => [row.name, numeric(row.count), numeric(row.waitUs / 1000)]));
  if (data.sqlHistory?.length) table('近期 SQL 资源记录', ['原生 SQL ID', '会话', '执行毫秒'],
    data.sqlHistory.map(row => [row.id, row.session, numeric(row.elapsedMs)]));
  const coverage = cell('details', '', 'settings-details');
  coverage.append(cell('summary', '采集来源与缺口'), importTable(['来源', '状态'], data.signals.map(signal =>
    [signal.source, signal.status === 'ok' ? '已采集' : signal.reason || '采集缺口'])));
  detail.append(coverage);
  const history = samples.filter(sample => sample.metrics?.dm8).slice(0, 20);
  table('最近原始采样', ['时间', '会话', '事务', '已观测等待', '证据'], history.map(sample => {
    const values = sample.metrics.dm8;
    return [formatTime(sample.collectedAt), numeric(values.sessions), numeric(values.transactions),
      values.signals.some(signal => signal.key === 'lockWaits' && signal.status === 'ok') ? numeric(values.waits.length) : '未采集',
      replaySampleLink(asset.id, sample.id)];
  }));
}

function renderOpenGaussAsset(detail, asset, samples) {
  detail.replaceChildren(cell('h3', asset.name), cell('p', `openGauss · ${asset.host}:${asset.port}/${asset.database}`),
    cell('p', [assetHealth(asset).label, formatTime(asset.lastSampleAt), asset.lastError].filter(Boolean).join(' · '), 'hint'));
  const links = cell('div', '', 'actions');
  const trend = cell('a', '查看 openGauss 实时趋势', 'monitor-link');
  trend.href = '#live?' + new URLSearchParams({asset: asset.id, engine: 'opengauss'});
  links.append(trend);
  const event = recentEvents.find(item => item.assetId === asset.id && item.kind === 'opengauss_lock_wait');
  if (event) {
    const link = cell('a', '打开 openGauss 锁等待事件', 'monitor-link');
    link.href = '#incidents?' + new URLSearchParams({event: event.id});
    links.append(link);
  }
  detail.append(links);
  const current = samples[0];
  const data = current?.collectedAt === asset.lastSampleAt ? current.metrics?.opengauss : null;
  if (!data) {
    detail.append(cell('p', '当前没有成功的 openGauss 样本。请核对版本、连接和监控权限。', 'empty'));
    return;
  }
  const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 1});
  const value = n => Number.isFinite(n) ? format.format(n) : '缺采';
  detail.append(cell('p', data.version, 'hint'));
  detail.append(importTable(['会话', '活动会话', '事务', '数据库容量 MiB'], [[value(data.sessions), value(data.activeSessions),
    value(data.transactions), Number.isFinite(data.databaseBytes) ? value(data.databaseBytes / 1048576) : '缺采']]));
  const signals = current.metrics.adapter?.signals || [];
  const lockSignal = signals.find(signal => signal.key === 'lockWaits');
  detail.append(cell('h4', 'openGauss 原生锁等待'));
  if (lockSignal?.status !== 'ok') {
    detail.append(cell('p', lockSignal?.reason || '锁等待缺采', 'warning'));
  } else if (data.waits?.length) {
    detail.append(importTable(['等待会话', '阻塞会话', '等待事件', '锁模式'], data.waits.map(wait =>
      [wait.waitingSession, wait.blockingSession || '未定位', wait.event, wait.mode])));
    if (data.waitsTruncated) detail.append(cell('p', '仅显示前 32 条等待记录。', 'hint'));
  } else {
    detail.append(cell('p', '当前样本未观测到事务锁等待。', 'hint'));
  }
  const coverage = cell('details', '', 'settings-details');
  coverage.append(cell('summary', '采集来源与缺口'), importTable(['来源', '状态'], signals.map(signal =>
    [signal.source, signal.status === 'ok' ? '已采集' : signal.reason || '缺采'])));
  detail.append(coverage, replaySampleLink(asset.id, current.id));
}

function renderKingbaseAsset(detail, asset, samples) {
  detail.replaceChildren(cell('h3', asset.name), cell('p', `金仓 V9 · ${asset.host}:${asset.port}/${asset.database}`),
    cell('p', [assetHealth(asset).label, formatTime(asset.lastSampleAt), asset.lastError].filter(Boolean).join(' · '), 'hint'));
  const event = recentEvents.find(item => item.assetId === asset.id && item.kind === 'kingbase_lock_wait');
  if (event) {
    const link = cell('a', '打开金仓锁等待事件', 'monitor-link');
    link.href = '#incidents?' + new URLSearchParams({event: event.id});
    detail.append(link);
  }
  const current = samples[0];
  const data = current?.status === 'ok' && current.collectedAt === asset.lastSampleAt ? current.metrics?.kingbase : null;
  if (!data) {
    detail.append(cell('p', '当前没有成功的金仓采样。请核对兼容模式、连接和监控权限。', 'empty'));
    return;
  }
  const report = current.metrics.adapter;
  const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:1});
  const value = n => Number.isFinite(n) ? format.format(n) : '未采集';
  const size = n => Number.isFinite(n) ? format.format(n / 1048576) + ' MiB' : '未采集';
  const signal = key => report?.signals?.find(item => item.key === key);
  const waits = data.waits || [];
  const tiles = cell('div', '', 'metric-grid');
  for (const [label, reading] of [['角色', report.role === 'standby' ? '备库' : '主库'], ['会话', value(data.sessions)],
    ['活动会话', value(data.activeSessions)], ['事务', value(data.transactions)],
    ['阻塞关系', signal('lockWaits')?.status === 'ok' ? value(waits.length) + (data.waitsTruncated ? '+' : '') : '未采集'],
    ['数据库容量', size(data.databaseBytes)]]) {
    const tile = cell('div');
    tile.append(cell('span', label), cell('strong', reading));
    tiles.append(tile);
  }
  detail.append(tiles, cell('small', `${data.version} · PostgreSQL 兼容模式 · 启动 ${formatTime(data.startedAt)}`, 'hint'));
  const trend = cell('a', '查看金仓实时趋势', 'monitor-link');
  trend.href = '#live?' + new URLSearchParams({asset:asset.id, engine:'kingbase'});
  detail.append(trend);
  if (currentRole === 'admin' && !currentOrganization) {
    const link = cell('a', '打开金仓 Grafana 专题', 'monitor-link');
    link.href = window.DbSphereLive.grafanaPath({section:'kingbase', asset:asset.id, engine:'kingbase',
      organization:asset.organizationId, cluster:asset.clusterName, event:event?.id,
      back:trend.hash.slice(1), from:Date.now()-3600000, to:Date.now()});
    void api('/api/live/integrations').then(state => {
      if (selectedAsset === asset.id && state.grafana && trend.isConnected) trend.after(link);
    }).catch(() => {});
  }
  const table = (heading, columns, rows, empty) => {
    const panel = cell('section', '', 'evidence monitor-table');
    panel.append(cell('h4', heading), rows.length ? importTable(columns, rows) : cell('p', empty, 'hint'));
    detail.append(panel);
  };
  renderNativeHA(detail, asset, samples, 'kingbase', data.ha);
  table('金仓锁阻塞链', ['等待会话', '持锁会话', '等待事件', '等待语句开始', '持锁事务开始'],
    waits.map(wait => [wait.waitingSession, wait.blockingSession === '0' ? '预备事务' : wait.blockingSession, wait.event,
      formatTime(wait.waitingQueryStarted), formatTime(wait.blockingTransactionStarted)]),
    signal('lockWaits')?.reason || '采样时未观测到阻塞关系');
  table('等待类别', ['类别', '会话数'], (data.waitCategories || []).map(row => [row.category, value(row.count)]),
    signal('sessions')?.reason || '采样时未观测到非空闲等待');
  const history = samples.filter(sample => sample.metrics?.kingbase?.sessionWaits?.length).slice(0,12);
  table('会话等待历史', ['时间', '会话', '类别', '事件', 'SQL ID', '证据'], history.flatMap(sample =>
    sample.metrics.kingbase.sessionWaits.slice(0, 8).map(row => [formatTime(sample.collectedAt),
      row.session, row.category, row.event, row.queryId || '未采集', replaySampleLink(asset.id, sample.id)])),
    signal('sessionWaits')?.reason || '保留窗口内尚无会话等待记录');
  table('长事务', ['会话', '状态', '开始时间', '事务时长 ms'],
    (data.longTransactions || []).map(row => [row.session, row.state, formatTime(row.startedAt), value(row.ageMs)]),
    signal('sessions')?.reason || '采样时没有超过 10 秒的事务');
  table('Top SQL 指纹', ['指纹', '次数', '累计 ms', '平均 ms', '最大 ms'],
    (data.topSql || []).map(row => [row.fingerprint, value(row.calls), value(row.totalMs), value(row.meanMs), value(row.maxMs)]),
    signal('topSql')?.reason || '当前统计周期尚无可见指纹');
  const replica = data.replication;
  const replication = replica?.receiver ? [['接收进程', replica.receiver === 'absent' ? '未观测到' : replica.receiver]]
    : replica ? [['已连接副本', value(replica.connected)], ['流式复制', value(replica.streaming)],
      ['最大回放差距', Number.isFinite(replica.maxReplayLagBytes) ? value(replica.maxReplayLagBytes) + ' B' : '未观测到']] : [];
  table('复制状态', ['指标', '值'], replication, signal('replication')?.reason || '未采集');
  const coverage = cell('details', '', 'settings-details');
  coverage.append(cell('summary', '采集来源与缺口'), importTable(['来源', '状态'], (report.signals || []).map(item =>
    [item.source, item.status === 'ok' ? '已采集' : item.reason || '采集缺口'])));
  detail.append(coverage);
  table('最近原始采样', ['时间', '会话', '事务', '容量', '证据'],
    samples.filter(sample => sample.metrics?.kingbase).slice(0,20).map(sample => {
      const reading = sample.metrics.kingbase;
      return [formatTime(sample.collectedAt), value(reading.sessions), value(reading.transactions), size(reading.databaseBytes),
        replaySampleLink(asset.id, sample.id)];
    }), '当前没有历史样本');
}

function renderNativeHA(detail, asset, samples, engine, ha) {
  if (!ha) return;
  const panel = cell('section', '', 'evidence monitor-table');
  panel.append(cell('h4', '主备拓扑与复制证据'));
  const labels = {primary:'主库', standby:'备库', normal:'单实例', VALID:'有效', INVALID:'失效',
    ASYNC_SEND:'正在同步', streaming:'流式复制', catchup:'追平中', downstream:'下游', upstream:'上游'};
  const label = value => labels[value] || value || '未观测';
  const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2});
  const delta = value => Number.isFinite(value)
    ? (ha.unit === 'bytes' ? format.format(value / 1048576) + ' MiB' : format.format(value) + ' LSN') : '未采集';
  panel.append(cell('p', [ha.node, label(ha.role), ha.watchGroup, ha.watchState, ha.state].filter(Boolean).join(' · '), 'hint'));
  const fields = [['当前位点', ha.current], ['接收位点', ha.received], ['已落盘', ha.flushed],
    ['回放位点', ha.replayed], ['本地回放差距', delta(ha.replayGap)], ['守护切换计数', ha.switches]];
  if (ha.archive) fields.push(['归档状态', label(ha.archive.state)], ['归档失败计数', ha.archive.failed],
    ['最近归档失败', ha.archive.lastFailedAt], ['最近成功归档', ha.archive.lastArchivedAt]);
  panel.append(importTable(['本地节点', '观测值'], fields.filter(([,value]) => value !== undefined && value !== null && value !== '')));
  if (ha.peers?.length) panel.append(importTable(['对端身份', '关系', '复制状态', '同步', '已发送', '已接收', '已落盘', '已回放', '传输差距', '回放差距'],
    ha.peers.map(peer => [peer.name, label(peer.kind), label(peer.state), label(peer.sync),
      peer.sent || '—', peer.received || '—', peer.flushed || '—', peer.replayed || '—', delta(peer.transferGap), delta(peer.replayGap)])));
  else panel.append(cell('p', ha.peersObserved ? '原生视图当前未报告对端。' : '当前采样没有对端证据。', 'hint'));
  panel.append(cell('p', (ha.peersTruncated ? '显示前 32 个对端 · ' : '') + ha.source, 'hint'));
  if (ha.peers?.some(peer => peer.applySource)) panel.append(cell('p', '主库侧对端回放位置按原生视图周期刷新，可与备库直采核对。', 'hint'));
  const latest = samples.find(sample => sample.metrics?.[engine]?.ha);
  if (latest?.metrics?.linux || latest?.metrics?.k8s) {
    const {linux, k8s} = latest.metrics;
    const infra = [];
    if (linux) infra.push(['Linux 采样', linux.status === 'ok' ? '已采集' : '未采集', replaySampleLink(asset.id, latest.id)]);
    if (k8s) infra.push(['Kubernetes Pod / PVC', k8s.status === 'ok' ? '已采集' : '未采集', replaySampleLink(asset.id, latest.id)]);
    panel.append(importTable(['同窗基础设施', '状态', '证据'], infra));
  }
  const events = recentEvents.filter(item => item.assetId === asset.id && item.kind?.startsWith(engine+'_ha_')).slice(0,6);
  if (events.length) {
    panel.append(importTable(['事件', '触发时间', '状态'], events.map(event => {
      const link = cell('a', event.title, 'monitor-link');
      link.href = '#incidents?' + new URLSearchParams({event:event.id});
      return [link, formatTime(event.startedAt), event.status === 'open' ? '处理中' : '已恢复'];
    })));
  }
  const history = samples.filter(sample => sample.metrics?.[engine]?.ha).slice(0,20);
  panel.append(cell('h5', '节点角色与位点时间线'), importTable(['采样时间', '节点', '角色', '回放差距', '证据'], history.map(sample => {
    const reading = sample.metrics[engine].ha;
    return [formatTime(sample.collectedAt), reading.node, label(reading.role), delta(reading.replayGap), replaySampleLink(asset.id, sample.id)];
  })));
  detail.append(panel);
}

function renderRedisAsset(detail, asset, samples) {
  detail.replaceChildren(cell('h3', asset.name), cell('p', `Redis · ${asset.host}:${asset.port}`),
    cell('p', [assetHealth(asset).label, formatTime(asset.lastSampleAt), asset.lastError].filter(Boolean).join(' · '), 'hint'));
  const event = recentEvents.find(item => item.assetId === asset.id && item.kind.startsWith('redis_'));
  if (event) {
    const link = cell('a', '打开 Redis 事件', 'monitor-link');
    link.href = '#incidents?' + new URLSearchParams({event:event.id});
    detail.append(link);
  }
  const sample = samples[0];
  const current = sample?.status === 'ok' && sample.collectedAt === asset.lastSampleAt ? sample.metrics : null;
  const redis = current?.redis;
  if (!redis) {
    detail.append(cell('p', '当前没有成功的 Redis 采样。请核对连接和 INFO 权限。', 'empty'));
    return;
  }
  const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:2});
  const show = n => Number.isFinite(n) ? format.format(n) : '未采集';
  const unit = (n, units) => Number.isFinite(n) ? show(n)+units : '未采集';
  const bytes = n => unit(Number.isFinite(n) ? n/1048576 : null, ' MiB');
  const interval = current.redisInterval || {};
  const mode = {sentinel:'Sentinel', cluster:'Cluster', standalone:'Redis 节点'}[redis.mode];
  const role = {primary:'主节点', replica:'副本', sentinel:'Sentinel'}[redis.role] || '待识别';
  const health = {ok:'可用', unavailable:'异常', unknown:'待核验', online:'在线', fail:'异常', loading:'加载中'};
  const cards = redis.mode === 'sentinel' ? [['主节点组',redis.sentinel?.group || '待配置'],['当前主节点',redis.sentinel?.master || '未采集'],
    ['组状态',health[redis.sentinel?.state] || '未采集'],['副本',show(redis.sentinel?.replicas)],['其他 Sentinel',show(redis.sentinel?.peers)],
    ['观测往返',unit(redis.latencyMs,' ms')]] : [['当前角色',role],['OPS',unit(redis.ops,' /s')],['会话',show(redis.clients)],
    ['窗口命中率',unit(interval.hitPercent,'%')],['窗口淘汰',show(interval.evicted)],['内存',bytes(redis.memoryBytes)],
    ['连接拒绝',show(interval.rejected)],['观测往返',unit(redis.latencyMs,' ms')]];
  const tiles = cell('div', '', 'metric-grid');
  for (const [label, reading] of cards) {
    const tile = cell('div');
    tile.append(cell('span', label), cell('strong', reading));
    tiles.append(tile);
  }
  const trend = cell('a','查看 Redis 实时趋势','monitor-link');
  trend.href = '#live?' + new URLSearchParams({asset:asset.id,engine:'redis'});
  detail.append(tiles,cell('small',`Redis ${redis.version} · ${mode}`,'hint'),trend);
  if (currentRole === 'admin' && !currentOrganization) {
    const link = cell('a','打开 Redis Grafana 专题','monitor-link');
    link.href = window.DbSphereLive.grafanaPath({section:'redis', asset:asset.id, engine:'redis',
      organization:asset.organizationId, cluster:asset.clusterName, event:event?.id,
      back:trend.hash.slice(1), from:Date.now()-3600000, to:Date.now()});
    void api('/api/live/integrations').then(state => {
      if (selectedAsset === asset.id && state.grafana && trend.isConnected) trend.after(link);
    }).catch(() => {});
  }
  const signal = key => current.adapter?.signals?.find(item => item.key === key);
  const table = (heading, columns, rows, empty) => {
    const panel = cell('section', '', 'evidence monitor-table');
    panel.append(cell('h4',heading), rows.length ? importTable(columns,rows) : cell('p',empty,'hint'));
    detail.append(panel);
  };
  if (redis.mode !== 'sentinel') {
    table('资源与持久化',['指标','值'],[
      ['连接上限',show(redis.maxClients)],['等待客户端',show(redis.blocked)],
      ['内存上限',redis.maxMemoryBytes===0 ? '未限制' : bytes(redis.maxMemoryBytes)],
      ['RDB 最近保存',redis.rdbLastSave>0 ? formatTime(new Date(redis.rdbLastSave*1000)) : '未观测到'],
      ['RDB 保存状态',redis.rdbStatus || '未采集'],['AOF',redis.aofEnabled===1?'已启用':redis.aofEnabled===0?'未启用':'未采集'],
      ['AOF 写入',redis.aofWriteStatus || '—'],['AOF 重写',redis.aofRewriteStatus || '—']
    ]);
    table('复制状态',['指标','值'],[['角色',role],['已连接副本',show(redis.connectedReplica)],
      ['副本连接',redis.replicationLink || '—'],['复制位置',show(redis.replicationOffset)]]);
    table('慢命令',['时间','命令类型','服务端执行时长'],(redis.slowCommands || []).map(row =>
      [formatTime(row.at),row.command,unit(row.durationUs,' μs')]),signal('slowCommands')?.reason || '当前没有慢命令样本');
  }
  if (redis.mode === 'cluster') {
    table('集群槽位',['状态','正常','疑似故障','故障'],
      redis.clusterState ? [[health[redis.clusterState],show(redis.slotsOk),show(redis.slotsPfail),show(redis.slotsFail)]] : [],
      signal('slots')?.reason || '当前没有槽位样本');
    table('分片与节点',['分片','槽位区间','节点 ID','角色','状态'],(redis.shards || []).flatMap((shard, index) =>
      shard.nodes.map(node=>[index+1,shard.slots.map(slot=>slot.start+'–'+slot.end).join(', '),node.id,
        node.role === 'master' ? '主节点' : node.role === 'replica' ? '副本' : '待识别',health[node.health] || '待核验'])),
      signal('shards')?.reason || '当前没有分片样本');
    if (redis.shardsTruncated) detail.append(cell('p','分片和节点只展示采样保留的范围。','hint'));
  }
  const coverage = cell('details','','settings-details');
  coverage.append(cell('summary','采集来源与缺口'),importTable(['来源','状态'],(current.adapter?.signals || []).map(item =>
    [item.source,item.status==='ok'?'已采集':item.reason || '采集缺口'])));
  detail.append(coverage);
  table('最近原始采样',['时间','角色','主节点','窗口淘汰','证据'],samples.filter(item=>item.metrics?.redis).slice(0,20).map(item=>
    [formatTime(item.collectedAt),{primary:'主节点',replica:'副本',sentinel:'Sentinel'}[item.metrics.redis.role] || '待识别',
      item.metrics.redis.sentinel?.master || '—',show(item.metrics.redisInterval?.evicted),replaySampleLink(asset.id,item.id)]),'当前没有历史样本');
}

function renderEtcdAsset(detail, asset, samples) {
  detail.replaceChildren(cell('h3',asset.name),cell('p',`etcd · ${asset.host}:${asset.port}`),
    cell('p',[assetHealth(asset).label,formatTime(asset.lastSampleAt),asset.lastError].filter(Boolean).join(' · '),'hint'));
  const event = recentEvents.find(item=>item.assetId===asset.id && item.kind.startsWith('etcd_'));
  if (event) {
    const link = cell('a','打开 etcd 事件','monitor-link');
    link.href = '#incidents?' + new URLSearchParams({event:event.id});
    detail.append(link);
  }
  const sample=samples[0];
  const metrics=sample?.status==='ok' && sample.collectedAt===asset.lastSampleAt ? sample.metrics : null;
  const etcd=metrics?.etcd;
  if (!etcd) {
    detail.append(cell('p','当前没有成功的 etcd 采样。请核对观测端点与 TLS 配置。','empty'));
    return;
  }
  const format = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
  const value = n=>Number.isFinite(n)?format.format(n):'未采集';
  const number = (n,unit)=>Number.isFinite(n)?value(n)+unit:'未采集';
  const capacity = n=>number(Number.isFinite(n)?n/1048576:null,' MiB');
  const windows=metrics.etcdInterval || {};
  const source=key=>metrics.adapter?.signals?.find(item=>item.key===key);
  const tiles = cell('div','','metric-grid');
  for(const [label,reading] of [
    ['健康',etcd.health===true?'通过':etcd.health===false?'异常':'未采集'],['Leader',etcd.leaderId || (etcd.hasLeader===0?'暂无 Leader':'未采集')],
    ['提案积压',value(etcd.proposalsPending)],['Raft 任期',etcd.raftTerm || '未采集'],
    ['WAL fsync',number(windows.wal?.meanMs,' ms')],['后端提交',number(windows.backend?.meanMs,' ms')],
    ['空间占用',capacity(etcd.sizeBytes)],['后端配额',capacity(etcd.quotaBytes)]
  ]){
    const card=cell('div');
    card.append(cell('span',label),cell('strong',reading));
    tiles.append(card);
  }
  const trend=cell('a','查看 etcd 实时趋势','monitor-link');
  trend.href='#live?'+new URLSearchParams({engine:'etcd',asset:asset.id});
  detail.append(tiles,cell('small',[`etcd ${etcd.version}`,etcd.clusterId && '集群 '+etcd.clusterId,
    etcd.memberId && '采样成员 '+etcd.memberId].filter(Boolean).join(' · '),'hint'),trend);
  if(currentRole==='admin' && !currentOrganization){
    const link=cell('a','打开 etcd Grafana 专题','monitor-link');
    link.href=window.DbSphereLive.grafanaPath({section:'etcd',asset:asset.id,engine:'etcd',organization:asset.organizationId,
      cluster:asset.clusterName,event:event?.id,back:trend.hash.slice(1),from:Date.now()-3600000,to:Date.now()});
    void api('/api/live/integrations').then(state=>{
      if(selectedAsset===asset.id && state.grafana && trend.isConnected) trend.after(link);
    }).catch(()=>{});
  }
  const table=(heading,columns,rows,empty)=>{
    const panel=cell('section','','evidence monitor-table');
    panel.append(cell('h4',heading),rows.length?importTable(columns,rows):cell('p',empty,'hint'));
    detail.append(panel);
  };
  table('etcd 集群成员',['成员','成员 ID','角色','端点'],(etcd.members || []).map(member=>[
    member.name || '待识别',member.id,member.id===etcd.leaderId?'Leader':member.learner?'Learner':etcd.leaderId?'Follower':'待识别',
    member.endpoint || '未采集'
  ]),source('etcdMembers')?.reason || '当前无成员列表');
  table('Raft 与提案',['指标','值'],[
    ['Raft 位置',etcd.raftIndex || '未采集'],['已应用位置',etcd.raftApplied || '未采集'],
    ['Leader 变更计数',value(etcd.leaderChanges)],['提交提案',value(etcd.proposalsCommitted)],
    ['应用提案',value(etcd.proposalsApplied)],['失败提案',value(etcd.proposalsFailed)],['后端使用',capacity(etcd.inUseBytes)]
  ]);
  table('存储延迟',['指标','采样间操作数','平均耗时','P95 桶上界'],[
    ['WAL fsync',value(windows.wal?.observations),number(windows.wal?.meanMs,' ms'),number(windows.wal?.p95UpperMs,' ms')],
    ['后端提交',value(windows.backend?.observations),number(windows.backend?.meanMs,' ms'),number(windows.backend?.p95UpperMs,' ms')]
  ]);
  if(asset.k8sCluster){
    const kube=etcd.kubernetes;
    table('Kubernetes API Server 同窗观测',['Context','已观测请求','请求错误','当前窗口平均耗时'],
      kube?[[kube.context,value(kube.requests),value(kube.errors),number(windows.kubernetes?.meanMs,' ms')]]:[],
      source('etcdAPIServer')?.reason || '等待 API Server 样本');
  }
  const expiry = date => {
    const expires=Date.parse(date);
    return Number.isFinite(expires) ? formatTime(date)+` · ${Math.ceil((expires-Date.now())/86400000)} 天` : '未采集';
  };
  if (asset.sslMode==='require') table('TLS 证书',['证书','到期时间'],[
    ['服务端',expiry(etcd.serverCertUntil)],['客户端',expiry(etcd.clientCertUntil)]
  ]);
  const coverage=cell('details','','settings-details');
  coverage.append(cell('summary','采集来源与缺口'),importTable(['来源','状态'],(metrics.adapter?.signals || []).map(item=>
    [item.source,item.status==='ok'?'已采集':item.reason || '采集缺口'])));
  detail.append(coverage);
  table('最近原始采样',['时间','Leader','积压提案','证据'],samples.filter(item=>item.metrics?.etcd).slice(0,20).map(item=>
    [formatTime(item.collectedAt),item.metrics.etcd.leaderId || '—',value(item.metrics.etcd.proposalsPending),replaySampleLink(asset.id,item.id)]),
    '当前没有历史样本');
}

function renderMySQLAsset(detail, asset, samples) {
  detail.replaceChildren(cell('h3', asset.name),
    cell('p', `${asset.host}:${asset.port}/${asset.database} · ${mysqlFamilyNames[asset.runtime]}`),
    cell('p', `采集状态：${assetHealth(asset).label} · ${formatTime(asset.lastSampleAt)}${asset.lastError ? ' · ' + asset.lastError : ''}`));
  const sample = samples[0];
  const metrics = sample?.status === 'ok' && sample.collectedAt === asset.lastSampleAt ? sample.metrics : null;
  if (!metrics?.mysql || !metrics.adapter) {
    detail.append(cell('p', '当前配置尚无成功采样。', 'empty'));
    return;
  }
  const data = metrics.mysql;
  const report = metrics.adapter;
  const role = { writable: '可写实例', read_only: '只读实例', replica: '复制副本', primary: '组复制主成员', secondary: '组复制从成员' }[report.role];
  const transport = report.transport;
  const tls = transport.verified ? `证书与主机名已验证${transport.protocol ? ' · ' + transport.protocol : ''}` : '未启用 TLS';
  const grid = cell('div', '', 'metric-grid');
  for (const [label, value] of [['版本', data.version], ['角色', role], ['当前连接', data.connections], ['运行线程', data.running], ['最大连接', data.maxConnections]]) {
    const metric = cell('div', '');
    metric.append(cell('span', label), cell('strong', value == null ? '未采集' : String(value)));
    grid.append(metric);
  }
  detail.append(grid, cell('p', `采集会话 · ${transport.readOnly ? '只读' : '只读状态异常'} · ${tls}`, 'hint'));
  const coverage = cell('details', '', 'settings-details');
  coverage.append(cell('summary', '采集能力与缺口'));
  const labels = {connections:'连接状态',lockWaits:'InnoDB 锁等待',sqlPerformance:'Top SQL 指纹',replication:'复制状态',
    innodbBufferPool:'InnoDB 缓冲池',activeTransactions:'活跃事务',replicaWorkers:'复制工作线程',groupReplication:'组复制成员'};
  const status = { ok: '已采集', partial: '部分采集', limited_permissions: '权限受限', not_configured: '未启用', unavailable: '采集失败' };
  const table = (headings, rows) => {
    const block = cell('div', '', 'monitor-table');
    block.append(importTable(headings, rows));
    return block;
  };
  coverage.append(table(['指标', '数据源', '采集状态'], report.signals.map(signal => [
    labels[signal.key] || signal.key, signal.source, `${status[signal.status] || '未知'}${signal.reason ? ' · ' + signal.reason : ''}`
  ])));
  detail.append(coverage);
  const available = key => report.signals.some(signal => signal.key === key && signal.status === 'ok');
  const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2});
  const value = reading => Number.isFinite(reading) ? format.format(reading) : '未采集';
  const live = cell('a', `查看 ${mysqlFamilyNames[asset.runtime]} 实时趋势`, 'monitor-link');
  live.href = '#live?' + new URLSearchParams({engine:asset.runtime,asset:asset.id});
  detail.append(live);
  if (data.bufferPool) {
    const pool = data.bufferPool;
    detail.append(cell('h3','InnoDB 缓冲池'),table(['总页数','空闲页','脏页','待处理读','待处理写','窗口命中率'],[[
      value(pool.pages),value(pool.freePages),value(pool.dirtyPages),value(pool.pendingReads),value(pool.pendingWrites),
      Number.isFinite(metrics.mysqlInterval?.bufferHitPercent) ? value(metrics.mysqlInterval.bufferHitPercent)+'%' : '未采集'
    ]]));
  }
  if (data.activeTransactions?.length) detail.append(cell('h3','活跃事务'),table(['线程','连接','事务毫秒','访问方式','隔离级别'],
    data.activeTransactions.map(row=>[row.thread,row.session || '—',value(row.ageMs),row.mode,row.isolation])));
  const connectionHistory = samples.slice(0, 12).filter(point => point.metrics?.mysql?.connections != null);
  if (connectionHistory.length) {
    const history = cell('details', '', 'settings-details');
    history.append(cell('summary', '最近连接采样'), table(['时间', '当前连接', '运行线程', '最大连接'],
      connectionHistory.map(point => [formatTime(point.collectedAt), String(point.metrics.mysql.connections),
        String(point.metrics.mysql.running ?? '未采集'), String(point.metrics.mysql.maxConnections)])));
    detail.append(history);
  }
  const incident = recentEvents.find(event => event.assetId === asset.id && event.kind === 'mysql_lock_wait');
  detail.append(cell('h3', 'InnoDB 锁等待'));
  if (incident) {
    const link = cell('button', incident.status === 'resolved' ? '查看最近锁等待事件' : '查看锁等待事件', 'ghost small-button');
    link.type = 'button';
    link.addEventListener('click', () => void openEvent(incident.id));
    detail.append(link);
  }
  if (available('lockWaits') && data.lockWaits?.length) {
    detail.append(table(['等待线程', '阻塞线程', '对象', '请求锁模式'], data.lockWaits.map(wait => [
      String(wait.waitingThread || '未知'), String(wait.blockingThread || '未知'), [wait.schema, wait.table].filter(Boolean).join('.') || '未采集', wait.mode || '未采集'
    ])));
    if (data.locksTruncated) detail.append(cell('p', '显示当前样本中的 20 条等待关系。', 'hint'));
  } else detail.append(cell('p', available('lockWaits') ? '本次采样未发现 InnoDB 锁等待。' : '本次锁等待信号不可用。', 'empty'));
  detail.append(cell('h3', 'Top SQL 指纹'));
  if (available('sqlPerformance') && data.topSql?.length) {
    detail.append(table(['指纹', '执行次数', '累计耗时 ms', '平均耗时 ms', 'P95 ms','P99 ms','扫描行数','错误'], data.topSql.map(row => [
      cell('code', row.digest), value(row.calls), value(row.totalMs), value(row.meanMs), value(row.p95Ms), value(row.p99Ms), value(row.rowsExamined),value(row.errors)
    ])));
  } else detail.append(cell('p', available('sqlPerformance') ? '指定数据库暂无指纹数据。' : '本次 SQL 指纹信号不可用。', 'empty'));
  detail.append(cell('h3', '复制通道'));
  if (data.gtidMode) detail.append(cell('p', `GTID 模式 ${data.gtidMode}`, 'hint'));
  if (data.semiSync) detail.append(cell('p', mysqlSemiSyncSummary(data.semiSync), 'hint'));
  if (available('replication') && data.replication?.length) {
    detail.append(table(['通道', '源实例标识', '接收线程', '应用线程', 'GTID', '最近 I/O 错误码', '落后秒数', '延迟等待秒'], data.replication.map(row => [
      row.name || '默认', row.sourceUuid || row.sourceId || '未采集', row.receiver, row.applier,
      row.gtidMode || (row.receivedApplied === true ? '已应用收到的 GTID' : row.receivedApplied === false ? '待应用' : '缺采'),
      value(row.lastIoError), value(row.lagSeconds), value(row.remainingDelaySeconds)
    ])));
    const workerRows = data.replication.flatMap(channel => (channel.workers || []).map(row => [channel.name || '默认',
      row.id,row.state,row.applying ? '应用中' : '—',value(row.lastApplyMs),value(row.lastError)]));
    if (workerRows.length) detail.append(cell('h4','复制工作线程'),table(['通道','工作线程','状态','事务','最近应用毫秒','错误码'],workerRows));
  } else detail.append(cell('p', available('replication') ? '本次采样未发现入站复制通道。' : '本次复制信号不可用。', 'empty'));
  if (asset.runtime === 'greatsql') {
    detail.append(cell('h3', '组复制成员'));
    if (data.groupMembers?.length) detail.append(table(['成员', '地址', '状态', '角色', '版本'], data.groupMembers.map(row => [
      row.id, `${row.host}:${row.port}`, row.state, row.role, row.version
    ])));
    else detail.append(cell('p', '当前采样没有可展示的组复制成员。', 'empty'));
  }
  const groupEvent = {mysql:'mysql_ha_replication',mariadb:'mariadb_ha_replication',greatsql:'greatsql_ha_group'}[asset.runtime];
  const replicaEvent = recentEvents.find(event=>event.assetId===asset.id && event.kind===groupEvent);
  if (replicaEvent) {
    const link=cell('a','查看复制通道事件','monitor-link');
    link.href='#incidents?'+new URLSearchParams({event:replicaEvent.id});
    detail.append(link);
  }
}

function mysqlSemiSyncSummary(state) {
  if (state.status === 'not_configured') return '半同步组件未启用';
  if (state.status !== 'ok') return '半同步状态缺采';
  const flag = value => value === true ? '启用' : value === false ? '未运行' : '缺采';
  const source = state.sourceEnabled === true && state.sourceActive === false ? '已配置，当前未运行' : flag(state.sourceActive);
  return [`源端半同步 ${source}`, `副本半同步 ${flag(state.replicaActive)}`,
    Number.isFinite(state.acknowledgers) && `确认副本 ${state.acknowledgers}`,
    Number.isFinite(state.fallbacks) && `源端退出次数 ${state.fallbacks}`].filter(Boolean).join(' · ');
}

function organizeAssetLayers(detail, asset, preferredLayer, restoreFocus = false) {
  const definitions = [
    ['pg-diagnostics', 'PostgreSQL'], ['sql-performance', 'Top SQL'],
    ['slow-logs', '慢 SQL 日志'], ['sql-plans', '执行计划'],
    ...(asset.runtime === 'managed' ? [] : [[asset.runtime === 'k8s' ? 'k8s-detail' : 'linux-detail',
      asset.runtime === 'k8s' ? 'Pod / Node / PVC' : 'Linux 主机']]),
    ['pooler-detail', 'PgBouncer'], ['patroni-detail', 'Patroni'], ['routing-detail', '代理与访问入口'], ['capacity-detail', '容量趋势']
  ];
  const labels = new Map(definitions);
  const headings = [...detail.querySelectorAll('h3[id]')].filter(heading => labels.has(heading.id));
  if (!headings.length) return;
  const panels = new Map();
  for (let index = 0; index < headings.length; index++) {
    const heading = headings[index];
    const next = headings[index + 1];
    const panel = document.createElement('section');
    panel.className = 'asset-layer';
    panel.id = `asset-layer-${heading.id}`;
    panel.setAttribute('role', 'tabpanel');
    detail.insertBefore(panel, heading);
    for (let node = heading; node && node !== next;) {
      const following = node.nextSibling;
      panel.append(node);
      node = following;
    }
    panels.set(heading.id, panel);
  }
  const nav = document.createElement('div');
  nav.className = 'actions layer-nav';
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-label', '实例监控层级');
  const buttons = new Map();
  const activate = id => {
    selectedAssetLayer = id;
    for (const [key, panel] of panels) {
      const active = key === id;
      panel.hidden = !active;
      const button = buttons.get(key);
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
  };
  for (const [id, panel] of panels) {
    const button = cell('button', labels.get(id), 'ghost small-button');
    button.type = 'button';
    button.id = `asset-tab-${id}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', panel.id);
    panel.setAttribute('aria-labelledby', button.id);
    button.addEventListener('click', () => activate(id));
    buttons.set(id, button);
    nav.append(button);
  }
  nav.addEventListener('keydown', event => {
    const keys = [...buttons.keys()];
    const current = keys.indexOf(selectedAssetLayer);
    const next = event.key === 'ArrowRight' ? (current + 1) % keys.length
      : event.key === 'ArrowLeft' ? (current - 1 + keys.length) % keys.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? keys.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    buttons.get(keys[next]).focus();
    activate(keys[next]);
  });
  detail.insertBefore(nav, panels.get(headings[0].id));
  const initial = panels.has(preferredLayer) ? preferredLayer : headings[0].id;
  activate(initial);
  if (restoreFocus) buttons.get(initial).focus();
}

function renderDiagnostics(target, diagnostics) {
  const heading = cell('h3', 'PostgreSQL 深度监控'); heading.id = 'pg-diagnostics'; target.append(heading);
  const rows = [
    ['等待与会话', 'activity', d => d.map(x => `${x.state}/${x.waitType}: ${x.sessions}`).join('；') || '无活动会话'],
    ['长事务', 'transactions', d => `${d.longTransactions} 个；idle in transaction ${d.idleInTransaction} 个`],
    ['锁阻塞', 'locks', d => `${d.blockedSessions} 个会话`],
    ['阻塞链', 'lockChain', d => d.length ? d.slice(0, 3).map(x => `${x.waitingPid} ← ${x.blockerPid} (${x.waitType || 'wait'})`).join('；') : '无阻塞链'],
    ['死锁与缓存', 'database', d => `${d.deadlocks} 次死锁；命中 ${d.blocksHit} / 读取 ${d.blocksRead}`],
    ['WAL', 'wal', d => `${(Number(d.bytes) / 1024 / 1024).toFixed(1)} MiB 累计；${d.records} 条记录`],
    ['归档', 'archiver', d => `成功 ${d.archivedCount}，失败 ${d.failedCount}`],
    ['检查点', 'checkpoints', d => `定时 ${d.timed}，请求 ${d.requested}`],
    ['复制槽', 'slots', d => `总数 ${d.total}，活跃 ${d.active}`],
    ['事务冻结年龄', 'freeze', d => `${d.xidAge} / ${d.maxAge} XID（${d.usedPercent}%）`],
    ['复制槽 WAL 保留', 'slotDetails', d => d.length ? d.slice(0, 3).map(x => `${x.name}: ${x.active ? '活跃' : '未活跃'} / ${x.walStatus || '未知'} / ${x.retainedBytes == null ? '保留量未采集' : (x.retainedBytes / 1024 / 1024).toFixed(1) + ' MiB'}`).join('；') : '无复制槽'],
    ['关键参数', 'settings', d => d.map(x => `${x.name}=${x.value}${x.unit || ''}`).join('；')],
    ['autovacuum', 'vacuum', d => d.length ? d.slice(0, 3).map(x => `${x.schema}.${x.table}: 死元组估计 ${x.deadRowsEstimate}`).join('；') : '暂无用户表'],
    ['表与索引', 'tables', d => d.length ? d.slice(0, 3).map(x => `${x.schema}.${x.table}: 总量 ${(x.totalBytes / 1024 / 1024).toFixed(1)} MiB / 索引 ${(x.indexBytes / 1024 / 1024).toFixed(1)} MiB`).join('；') : '暂无用户表']
  ];
  const list = document.createElement('div'); list.className = 'diagnostic-list';
  for (const [label, key, format] of rows) {
    const entry = diagnostics[key];
    const row = document.createElement('div');
    row.append(cell('strong', label), cell('span', entry?.status === 'ok' ? format(entry.data) : `未采集：${entry?.reason || '未知'}`));
    list.append(row);
  }
  target.append(list);
}

function renderSqlPerformance(target, performance) {
  const heading = cell('h3', 'Top SQL 指纹'); heading.id = 'sql-performance'; target.append(heading);
  if (performance.status !== 'ok') {
    target.append(cell('p', `SQL 性能未采集：${performance.reason || performance.status}。启用 pg_stat_statements 后自动出现聚合指标。`, 'warning'));
    renderRelatedEventButtons(target, performance.eventIds);
    return;
  }
  target.append(cell('p', `来源 pg_stat_statements · ${formatTime(performance.collectedAt)} · 样本 ${performance.sampleId} · ${performance.comparison === 'interval' ? '相邻采样增量' : '扩展累计值（无可比样本）'}`, 'evidence'));
  target.append(cell('p', '默认不采集或保存 SQL 正文；指纹只在当前实例内比较，跨大版本升级不保证稳定。', 'hint'));
  if (performance.truncated) target.append(cell('p', '只采集累计耗时最高的前 50 个指纹，低排名语句可能没有趋势。', 'hint'));
  if (performance.hiddenQueryCount) target.append(cell('p', `${performance.hiddenQueryCount} 条语句缺少可见 Query ID，未纳入指纹比较。`, 'warning'));
  if (!performance.statements.length) target.append(cell('p', '暂无可见 SQL 指纹。', 'empty'));
  const list = document.createElement('div'); list.className = 'diagnostic-list';
  for (const [index, row] of performance.statements.entries()) {
    const entry = document.createElement('div');
    const delta = row.delta;
    entry.append(cell('strong', `Query ID ${row.queryId}`));
    entry.append(cell('span', delta
      ? `本期调用 ${delta.calls} 次 · 平均 ${delta.averageExecMs.toFixed(1)} ms · 总耗时 ${delta.totalExecMs.toFixed(1)} ms · 共享块读/写 ${delta.sharedBlocksRead}/${delta.sharedBlocksWritten} · 临时块读/写 ${delta.tempBlocksRead}/${delta.tempBlocksWritten}`
      : `累计调用 ${row.calls} 次 · 总耗时 ${row.totalExecMs.toFixed(1)} ms · 共享块读/写 ${row.sharedBlocksRead}/${row.sharedBlocksWritten} · 临时块读/写 ${row.tempBlocksRead}/${row.tempBlocksWritten}`));
    if (row.regression) entry.append(cell('span', `平均耗时较上一窗口上升 ${row.regression.ratio.toFixed(1)} 倍；请结合事件和资源证据复核。`, 'warning'));
    if (index < 5 && row.trend?.length) entry.append(cell('span', row.trend.slice(-3).map(point =>
      `${formatTime(point.at)}：${point.averageExecMs.toFixed(1)} ms` +
      (point.linuxCpuPercent == null ? '' : ` / CPU ${point.linuxCpuPercent}%`) +
      (point.linuxMemoryPercent == null ? '' : ` / 内存 ${point.linuxMemoryPercent}%`) +
      (point.podPhase ? ` / Pod ${point.podPhase}` : '') +
      (point.podRestarts == null ? '' : ` / 重启 ${point.podRestarts}`)).join('；'), 'evidence'));
    list.append(entry);
  }
  target.append(list);
  renderRelatedEventButtons(target, performance.eventIds);
}

function renderRelatedEventButtons(target, eventIds = []) {
  if (!eventIds.length) return;
  const events = document.createElement('div'); events.className = 'actions';
  for (const id of eventIds) {
    const link = cell('button', `关联事件 ${id.slice(0, 8)}`, 'ghost small-button');
    link.addEventListener('click', () => showEvent(id)); events.append(link);
  }
  target.append(events);
}

async function* slowLogRecords(file, csv) {
  const reader = file.stream().pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
  let record = '', quoted = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const char of value) {
        record += char;
        if (record.length > 60000) throw new Error('一条日志超过 60 KB。');
        if (csv && char === '"') quoted = !quoted;
        if (char === '\n' && !quoted) {
          if (record.trim()) yield record;
          record = '';
        }
      }
    }
    if (quoted) throw new Error('CSV 日志末尾存在未完整写入的记录。');
    if (record.trim()) yield record;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* slowLogBatches(file, format) {
  const encoder = new TextEncoder();
  let records = [], bytes = 0, encodedBytes = 0;
  for await (const record of slowLogRecords(file, format === 'csvlog')) {
    const size = encoder.encode(record).byteLength;
    const encoded = encoder.encode(JSON.stringify(record)).byteLength - 2;
    if (size > 60000 || encoded > 130000) throw new Error('一条日志超过导入上限。');
    if (records.length === 200 || bytes + size > 60000 || encodedBytes + encoded > 130000) {
      yield records.join('');
      records = []; bytes = 0; encodedBytes = 0;
    }
    records.push(record);
    bytes += size;
    encodedBytes += encoded;
  }
  if (records.length) yield records.join('');
}

function renderSlowLogs(target, asset, entries) {
  const heading = cell('h3', '慢 SQL 日志'); heading.id = 'slow-logs'; target.append(heading);
  target.append(cell('p', '选择 UTF-8 的 PostgreSQL csvlog 或 jsonlog。文件按完整记录分批导入，重跑时自动跳过已导入的记录。日志正文和参数在导入时丢弃。', 'hint'));
  const form = document.createElement('form'); form.className = 'actions';
  form.hidden = currentRole !== 'admin';
  const format = document.createElement('select');
  for (const value of ['csvlog', 'jsonlog']) {
    const option = document.createElement('option'); option.value = value; option.textContent = value;
    format.append(option);
  }
  const file = document.createElement('input'); file.type = 'file'; file.required = true;
  file.accept = '.csv,.json,.log,.txt';
  const submit = cell('button', '增量导入'); submit.type = 'submit';
  const progress = cell('p', '', 'hint'); progress.setAttribute('aria-live', 'polite');
  form.append(format, file, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!file.files?.[0]) return;
    const selected = file.files[0], source = format.value;
    const totals = { scanned: 0, imported: 0, duplicates: 0, ignored: 0 };
    const report = () => `已扫描 ${totals.scanned} 条，新增 ${totals.imported} 条，重复 ${totals.duplicates} 条，忽略 ${totals.ignored} 条。`;
    submit.disabled = true; file.disabled = true; format.disabled = true;
    try {
      for await (const content of slowLogBatches(selected, source)) {
        const result = await api(`/api/assets/${asset.id}/slow-logs/import`, 'POST', { format: source, content });
        for (const key of Object.keys(totals)) totals[key] += result[key];
        progress.textContent = report();
      }
      notice(report());
      if (target.isConnected) await showAsset(asset.id, 'slow-logs');
    } catch (error) {
      progress.textContent = `${report()} ${error.message}`;
      notice(progress.textContent, true);
    } finally { submit.disabled = false; file.disabled = false; format.disabled = false; }
  });
  target.append(form, progress);
  if (!entries.length) target.append(cell('p', '近 24 小时没有导入的慢 SQL 记录。', 'empty'));
  for (const row of entries.slice(0, 30)) {
    const item = document.createElement('div'); item.className = 'evidence';
    item.append(cell('span', `${formatTime(row.observedAt)} · ${row.database || '库名待核对'} · ${row.durationMs.toFixed(1)} ms · ${row.queryId ? `Query ID ${row.queryId}` : 'Query ID 未提供'} · ${row.sourceFormat}`));
    for (const id of row.eventIds) {
      const link = cell('button', `事件 ${id.slice(0, 8)}`, 'ghost small-button');
      link.addEventListener('click', () => showEvent(id)); item.append(link);
    }
    target.append(item);
  }
}

function renderPlanComparison(comparison, assetId, currentId) {
  const detail = cell('details', '', 'evidence');
  detail.append(cell('summary', '查看计划前后对照'));
  const labels = { executionMs: '执行耗时 ms', estimateFactor: '最大行数估算偏差倍数', tempReadBlocks: '根节点临时读块', tempWrittenBlocks: '根节点临时写块' };
  const display = value => typeof value === 'number' ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '—';
  const rows = [...(comparison.operations || []), ...(comparison.measurements || [])].map(row => [labels[row.name] || row.name, display(row.before), display(row.after)]);
  const table = importTable(['扫描、连接与指标', '事前', '事后'], rows);
  table.setAttribute('aria-label', 'SQL 执行计划前后对照');
  const wrap = cell('div', '', 'monitor-table'); wrap.append(table); detail.append(wrap);
  const references = cell('div', '', 'actions');
  for (const [label, id] of [['事前计划摘要', comparison.priorId], ['事后计划摘要', currentId]]) {
    const link = cell('a', label, 'monitor-link'); link.href = `/api/assets/${assetId}/sql-plans/${id}`;
    references.append(link);
  }
  detail.append(references);
  return detail;
}

function renderSqlPlans(target, asset, plans) {
  const heading = cell('h3', '执行计划证据'); heading.id = 'sql-plans'; target.append(heading);
  target.append(cell('p', `导入从 ${asset.database} 取得的 EXPLAIN JSON。带 Query Identifier 的计划会核对该标识。保存的摘要仅包含节点和统计数值。`, 'hint'));
  const form = document.createElement('form'); form.className = 'actions';
  form.hidden = currentRole !== 'admin';
  const queryId = document.createElement('input'); queryId.placeholder = 'Query ID';
  queryId.required = true; queryId.pattern = '-?[0-9]{1,20}';
  const file = document.createElement('input'); file.type = 'file'; file.accept = '.json'; file.required = true;
  const submit = cell('button', '导入计划'); submit.type = 'submit';
  form.append(queryId, file, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      if (file.files[0].size > 50000) throw new Error('计划文件超过 50 KiB。');
      await api(`/api/assets/${asset.id}/sql-plans`, 'POST', {
        queryId: queryId.value, database: asset.database, observedAt: new Date().toISOString(), plan: (await file.files[0].text()).replace(/^\uFEFF/, '')
      });
      notice('执行计划摘要已导入。'); await showAsset(asset.id);
    } catch (error) { notice(error.message, true); }
  });
  target.append(form);
  if (!plans.length) target.append(cell('p', '尚无执行计划证据。', 'empty'));
  for (const plan of plans.slice(0, 20)) {
    const item = document.createElement('div'); item.className = 'evidence';
    item.append(cell('span', `Query ID ${plan.queryId} · ${plan.database || '库名待核对'} · ${formatTime(plan.observedAt)} · ${plan.summary.nodeCount} 个节点 · ${plan.summary.executionMs == null ? '无实际执行时间' : `${plan.summary.executionMs.toFixed(1)} ms`}`));
    if (plan.summary.queryIdentity === 'explain') item.append(cell('small', '已核对计划 Query Identifier'));
    if (plan.comparison?.shapeChanged) item.append(cell('span', '计划结构较上一份变化', 'warning'));
    if (plan.comparison?.executionRatio >= 2) item.append(cell('span', `导入计划的执行时间比前次高 ${plan.comparison.executionRatio.toFixed(1)} 倍，请结合采样复核。`, 'warning'));
    if (plan.comparison) item.append(renderPlanComparison(plan.comparison, asset.id, plan.id));
    for (const id of plan.eventIds) {
      const link = cell('button', `事件 ${id.slice(0, 8)}`, 'ghost small-button');
      link.addEventListener('click', () => showEvent(id)); item.append(link);
    }
    target.append(item);
  }
}

function eventPagePath() {
  const query = new URLSearchParams({ limit: '50', status: $('event-status').value,
    q: $('event-search').value.trim() });
  if (eventCursors[eventPageIndex]) query.set('cursor', eventCursors[eventPageIndex]);
  return `/api/events/page?${query}`;
}

async function loadEventPage() {
  const request = ++eventPageRequest;
  const page = await api(eventPagePath());
  if (request !== eventPageRequest) return;
  eventCursors = eventCursors.slice(0, eventPageIndex + 1);
  if (page.nextCursor) eventCursors.push(page.nextCursor);
  renderEvents(page.events, page.hasMore);
}

function resetEventPage() {
  if (!eventServerPaging) { renderLegacyEvents(recentEvents); return; }
  eventCursors = [''];
  eventPageIndex = 0;
  clearTimeout(eventSearchTimer);
  eventSearchTimer = setTimeout(() => loadEventPage().catch(error => notice(error.message, true)), 250);
}

function renderLegacyEvents(events) {
  recentEvents = events;
  const query = $('event-search').value.trim().toLocaleLowerCase('zh-CN');
  const status = $('event-status').value;
  const filtered = events.filter(event => (status === 'all' || event.status === status) &&
    (!query || [event.id, event.title, event.assetName || ''].some(value =>
      value.toLocaleLowerCase('zh-CN').includes(query))));
  renderEvents(filtered, false,
    `显示 ${filtered.length} / ${events.length} 条最近事件；列表最多包含 200 条。完整事件 ID 可按回车直达。`);
}

function renderEvents(events, hasMore, summary) {
  const list = $('event-list'); list.replaceChildren();
  $('event-filter-summary').textContent = summary || `第 ${eventPageIndex + 1} 页 · 显示 ${events.length} 条${hasMore ? '，还有更多' : ''}；搜索覆盖已保留的历史事件。完整事件 ID 可按回车直达。`;
  $('event-prev').disabled = eventPageIndex === 0;
  $('event-next').disabled = !hasMore;
  if (!events.length) { list.append(cell('p', '当前筛选没有匹配事件。', 'empty')); return; }
  for (const event of events) {
    const button = cell('button', '', 'event-button incident-card');
    button.dataset.eventId = event.id;
    button.append(cell('strong', event.title, 'incident-card-title'));
    const meta = cell('span', '', 'incident-card-meta');
    meta.append(cell('span', event.status === 'open' ? '处理中' : '已恢复',
      `incident-status ${event.status === 'open' ? 'is-open' : 'is-resolved'}`));
    meta.append(cell('span', event.assetName || '已删除资产'));
    button.append(meta);
    button.append(cell('small', `事件 ${event.id.slice(0, 8)} · ${formatTime(event.startedAt)}`, 'incident-card-time'));
    button.classList.toggle('selected', event.id === selectedEvent);
    if (event.id === selectedEvent) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => openEvent(event.id));
    list.append(button);
  }
}

async function openEvent(id, updateHash = true, monitoringReturn = '') {
  try {
    await showEvent(id, updateHash, monitoringReturn);
    if (selectedEvent === id && matchMedia('(max-width: 1080px)').matches)
      $('event-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (location.hash.startsWith('#incidents?') && new URLSearchParams(location.hash.split('?')[1]).get('event') === id)
      $('event-detail').replaceChildren(cell('p', error.message, 'warning'));
    else notice(error.message, true);
  }
}

let workbenchStatus = 'all';
const dutyTaskLabels = { accept: '待接班', follow_up: '待跟进', delivery_failed: '投递失败', verify_recovery: '待核验恢复' };
function renderAlerts(alerts, incidents) {
  const list = $('alert-list'); list.replaceChildren();
  if (incidents) {
    const select = cell('select');
    select.setAttribute('aria-label', '值班事件范围');
    const choices = [['all', '全部事件'], ['open', '处理中'], ['resolved', '最近 72 小时已恢复'], ...Object.entries(dutyTaskLabels)];
    if (currentRole === 'operator') choices.push(['mine', '我的值班待办']);
    for (const [value, label] of choices) {
      const option = cell('option', label); option.value = value; select.append(option);
    }
    select.value = choices.some(([value]) => value === workbenchStatus) ? workbenchStatus : 'all';
    const rows = cell('div', '', 'list');
    list.append(select, rows);
    const render = () => {
      rows.replaceChildren();
      const filtered = incidents.filter(item => {
        if (select.value === 'mine') return item.owner === currentUsername && item.tasks?.length;
        return select.value === 'all' || item.status === select.value || item.tasks?.includes(select.value);
      });
      if (!filtered.length) { rows.append(cell('p', '此范围没有值班事件。', 'empty')); return; }
      for (const item of filtered) {
        const line = cell('article', '', 'list-item');
        const info = cell('div');
        const action = cell('button', `${item.assetName} · ${item.title}`, 'event-button');
        action.addEventListener('click', () => openEvent(item.id));
        const state = item.status === 'resolved' ? '已恢复' : item.recoveringSignals ? '恢复观察中' : item.ack ? '已确认' : '待确认';
        const tags = [state, item.owner && `接班人 ${item.owner}`, ...(item.tasks || []).map(task => dutyTaskLabels[task]),
          item.severity || '级别未知', item.activeSignals > 0 && `${item.activeSignals} 项触发`,
          item.missingSignals > 0 && `${item.missingSignals} 项缺采`, item.mutedSignals > 0 && `${item.mutedSignals} 项静默`,
          item.maintenance && '有维护或静默记录', item.handoff && '已交接', item.falsePositive && '已记录误报'].filter(Boolean);
        const time = `起点 ${formatTime(item.start)} · 最近触发 ${formatTime(item.lastTrigger)} · 恢复 ${formatTime(item.end)}`;
        const counts = item.notifications || {};
        const delivery = `已送达 ${counts.delivered || 0} · 待投递 ${counts.pending || 0} · 失败 ${counts.failed || 0} · 已跳过 ${counts.skipped || 0}`;
        info.append(action, cell('small', tags.join(' · ')), cell('small', time),
          cell('small', [item.cluster, (item.sources || []).join(' / '), delivery].filter(Boolean).join(' · ')));
        line.append(info);
        rows.append(line);
      }
    };
    select.addEventListener('change', () => { workbenchStatus = select.value; render(); });
    render();
    return;
  }
  if (!alerts.length) { list.append(cell('p', '当前没有触发中的告警。', 'empty')); return; }
  for (const alert of alerts) {
    const button = cell('button', `${alert.assetName} · ${alert.rule.title} · ${alert.rule.severity} · ${formatAlertValue(alert.rule.metric, alert.state.lastValue)}${alert.state.missingSince ? ' · 指标已失联' : ''}${alert.state.mutedBy ? ' · 通知已静默' : ''}`, 'event-button');
    button.addEventListener('click', () => openEvent(alert.state.eventId));
    list.append(button);
  }
}

function renderSilenceOptions(assets, rules) {
  for (const [id, items, label] of [['silence-asset', assets, 'name'], ['silence-rule', rules, 'title']]) {
    const select = $(id);
    const selected = select.value;
    select.replaceChildren(cell('option', id === 'silence-asset' ? '全部资产' : '全部规则'));
    select.firstChild.value = '';
    for (const item of items) {
      const option = cell('option', item[label]); option.value = item.id; select.append(option);
    }
    select.value = selected;
  }
}

function renderSilences(silences, assets, rules) {
  const list = $('silence-list'); list.replaceChildren();
  if (!silences.length) { list.append(cell('p', '尚未创建静默或维护窗。', 'empty')); return; }
  const assetNames = new Map(assets.map(asset => [asset.id, asset.name]));
  const ruleNames = new Map(rules.map(rule => [rule.id, rule.title]));
  const now = Date.now();
  for (const silence of silences) {
    const expired = Date.parse(silence.endsAt) <= now;
    const upcoming = Date.parse(silence.startsAt) > now;
    const status = silence.revokedAt ? '已撤销' : expired ? '已结束' : upcoming ? '待开始' : '生效中';
    const item = document.createElement('article'); item.className = 'list-item';
    const info = document.createElement('div');
    info.append(cell('strong', `${silence.kind === 'maintenance' ? '计划维护' : '告警静默'} · ${status}`));
    info.append(cell('small', `${assetNames.get(silence.assetId) || (silence.assetId ? '已删除资产' : '全部资产')} · ${ruleNames.get(silence.ruleId) || (silence.ruleId ? silence.ruleId : '全部规则')}`));
    info.append(cell('small', `${formatTime(silence.startsAt)} 至 ${formatTime(silence.endsAt)} · ${silence.reason}`));
    item.append(info);
    if (!silence.revokedAt && !expired) {
      const revoke = cell('button', '撤销', 'danger small-button write-action');
      revoke.addEventListener('click', async () => {
        try { await api(`/api/silences/${silence.id}`, 'DELETE'); notice('时间窗已撤销；下次采样将恢复通知。'); await refresh(); }
        catch (error) { notice(error.message, true); }
      });
      item.append(revoke);
    }
    list.append(item);
  }
}

function renderNotifications(notifications) {
  const list = $('notification-list'); list.replaceChildren();
  if (!notifications.length) { list.append(cell('p', '暂无通知记录。配置通道后，新的告警事件会投递。', 'empty')); return; }
  const labels = { pending: '待投递', delivered: '已送达', skipped: '未配置或未达到路由级别', failed: '投递失败' };
  for (const item of notifications.slice(0, 30)) {
    const row = document.createElement('div'); row.className = 'list-item';
    const button = cell('button', `${item.assetName} · ${item.channel === 'email' ? '邮件' : 'Webhook'} · ${labels[item.status] || item.status} · ${item.kind} · ${formatTime(item.observedAt)}${item.lastError ? ' · ' + item.lastError : ''}`, 'event-button');
    button.addEventListener('click', () => showEvent(item.eventId));
    row.append(button);
    if (item.status === 'failed') {
      const retry = cell('button', '重试', 'ghost small-button write-action');
      retry.addEventListener('click', async () => {
        try { await api(`/api/notifications/${item.id}/retry`, 'POST'); notice('通知已重新加入投递队列。'); await refresh(); }
        catch (error) { notice(error.message, true); }
      });
      row.append(retry);
    }
    list.append(row);
  }
}

function renderStorage(storage) {
  const target = $('storage-detail'); target.replaceChildren();
  if (storage.mode === 'scoped') {
    target.append(cell('p', '资产范围只读账号不显示全平台 PG18 存储统计。', 'empty'));
    return;
  }
  if (storage.mode === 'sqlite-preview') {
    target.append(cell('p', '当前是 SQLite 预览模式；正式长期存储需独立 PostgreSQL 18。', 'warning'));
    return;
  }
  const mib = value => `${(value / 1024 / 1024).toFixed(1)} MiB`;
  const capacity = storage.sampleCapacity;
  const estimate = value => Number.isFinite(value) ? `${mib(value)}（估算）` : '需至少 7 天采样';
  const grid = document.createElement('div'); grid.className = 'metric-grid';
  for (const [label, value] of [
    ['PG18 数据库占用', mib(storage.databaseBytes)],
    ['采样分区占用', mib(storage.samplePartitionBytes)],
    ['事件分区占用', mib(storage.eventPartitionBytes)],
    ['采样总数', storage.sampleCount],
    ['事件数 / 未结', `${storage.eventCount} / ${storage.openEventCount}`],
    ['预计每日采样', storage.estimatedSamplesPerDay],
    ['预计每日采样增长', `${mib(storage.estimatedSampleBytesPerDay)}（粗估）`],
    ['采样保留期', storage.retentionDays ? `${storage.retentionDays} 天` : '未启用自动清理'],
    ...(capacity ? [
      ['按保留期预计采样空间', capacity.status === 'unbounded' ? '取决于累计采样量' : estimate(capacity.retainedBytes)],
      ['未来 30 天预计新增采样', estimate(capacity.newBytesIn30Days)]
    ] : []),
    ['已结事件保留期', storage.eventRetentionDays ? `${storage.eventRetentionDays} 天` : '永久保留'],
    ['最早采样', formatTime(storage.oldestSampleAt)],
    ['PG18 监控存储备份', storage.backup?.status === 'ok'
      ? `${storage.backup.ageHours} 小时前 · ${storage.backup.backupId}` : '未知 / 未配置'],
    ['备份上报恢复点', storage.backup?.status === 'ok' ? formatTime(storage.backup.restorePointAt) : '未知']
  ]) {
    const box = document.createElement('div'); box.append(cell('span', label), cell('strong', String(value))); grid.append(box);
  }
  target.append(grid);
  if (storage.backup?.status !== 'ok') {
    target.append(cell('p', storage.backup?.reason ?? '监控存储备份状态未知', 'warning'));
    return;
  }
  if (!storage.backup.restoreTests?.length) {
    target.append(cell('p', '当前备份尚未上报隔离恢复演练。', 'hint'));
    return;
  }
  const seconds = value => Number.isFinite(value) ? `${value.toLocaleString('zh-CN', {maximumFractionDigits: 3})} 秒` : '—';
  target.append(cell('h3', 'PG18 监控库恢复演练'));
  for (const test of storage.backup.restoreTests) {
    const record = cell('div', '', 'evidence');
    const verified = test.verification === 'verified';
    record.append(cell('strong', `${test.id || test.backupId} · ${verified ? '隔离核验通过' : '待核对'}`),
      cell('p', `备份 ${test.backupId} · 备份恢复点 ${formatTime(test.targetAt)} · 恢复验收 ${formatTime(test.finishedAt)}`),
      cell('p', `实测 RPO ${seconds(test.rpoSeconds)} · 实测 RTO ${seconds(test.rtoSeconds)}`),
      cell('p', `事件 ${test.eventsReadable ? '可读' : '待核对'} · 配置 ${test.configurationReadable ? '可读' : '待核对'} · 历史采样 ${test.samplesReadable ? '可读' : '待核对'}`));
    if (test.isolated) record.append(cell('p', `备份前标记 ${test.beforeMarker} · 排除备份后标记 ${test.afterMarker}`));
    const digest = document.createElement('details');
    digest.append(cell('summary', '归档 SHA-256'), cell('pre', test.archiveSha256));
    record.append(digest);
    target.append(record);
  }
}

const historyMetrics = {
  connections: '连接数', replicationLagBytes: '复制延迟', databaseBytes: '数据库容量', linuxCpuPercent: 'Linux CPU 使用率'
};

async function loadHistoryPolicies() {
  const target = $('history-policies');
  if (currentRole !== 'admin') return;
  target.replaceChildren(cell('p', '正在读取指标保留策略。', 'empty'));
  try {
    const [{ policies }] = await Promise.all([api('/api/admin/history-retention'), loadOrganizations(false)]);
    const form = cell('form', '', 'response-form');
    const org = accessSelect(form, '组织', 'organization', organizationOptions(), [currentOrganization || defaultOrganizationID]);
    const metric = accessSelect(form, '指标', 'metric', Object.entries(historyMetrics), ['connections']);
    const raw = accessInput(form, '原始值保留天数', 'rawDays', '7', { type: 'number', min: 1, max: 90, required: true });
    const hourly = accessInput(form, '小时汇总保留天数', 'hourlyDays', '90', { type: 'number', min: 1, max: 365, required: true });
    const submit = cell('button', '保存保留策略'); submit.type = 'submit';
    form.append(submit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await api('/api/admin/history-retention', 'PUT', {
          organizationId: org.value, metric: metric.value, rawDays: raw.valueAsNumber, hourlyDays: hourly.valueAsNumber
        });
        notice('已保存保留策略。');
        await loadHistoryPolicies();
      } catch (error) { notice(error.message, true); submit.disabled = false; }
    });
    target.replaceChildren(form, statementTextSettings());
    if (!policies.length) target.append(cell('p', '暂无指标分层策略。', 'empty'));
    for (const policy of policies) {
      const line = cell('div', '', 'list-item');
      line.append(cell('span', organizationName(policy.organizationId) + ' · ' + historyMetrics[policy.metric] +
        ' · 原始 ' + policy.rawDays + ' 天 · 小时汇总 ' + policy.hourlyDays + ' 天 · 归档至 ' + formatTime(policy.archiveThrough)));
      const edit = cell('button', '编辑', 'ghost small-button'); edit.type = 'button';
      edit.addEventListener('click', () => {
        org.value = policy.organizationId; metric.value = policy.metric;
        raw.value = policy.rawDays; hourly.value = policy.hourlyDays; raw.focus();
      });
      line.append(edit);
      target.append(line);
    }
  } catch (error) { target.replaceChildren(cell('p', error.message, 'warning')); }
}

function statementTextSettings() {
  const panel = cell('details', '', 'settings-details');
  panel.append(cell('summary', 'SQL 原文保留'));
  const form = cell('form', '', 'response-form');
  const org = accessSelect(form, '组织', 'organizationId', organizationOptions(), [currentOrganization || defaultOrganizationID]);
  const days = accessInput(form, '保留天数（0 表示关闭）', 'days', '0', {type:'number', min:0, max:30, step:1, required:true});
  const save = cell('button', '保存 SQL 原文保留策略');
  save.type = 'submit';
  const status = cell('p', '', 'hint');
  status.setAttribute('role', 'status');
  form.append(save, status);
  panel.append(cell('p', '策略适用于管理员在事件复测中手动附加的 SQL 原文。'), form);
  const path = '/api/admin/statement-text-retention';
  let request = 0;
  async function load() {
    const id = ++request;
    save.disabled = days.disabled = true;
    status.textContent = '正在读取策略…';
    try {
      const policy = await api(path + '?' + new URLSearchParams({organizationId:org.value}));
      if (id !== request) return;
      days.value = policy.days;
      save.disabled = days.disabled = false;
      status.textContent = '';
    } catch (error) { if (id === request) status.textContent = error.message; }
  }
  panel.addEventListener('toggle', () => { if (panel.open) void load(); });
  org.addEventListener('change', () => void load());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    org.disabled = save.disabled = true;
    try {
      const policy = await api(path, 'PUT', {organizationId:org.value, days:days.valueAsNumber});
      days.value = policy.days;
      status.textContent = '已保存 SQL 原文保留策略';
    } catch (error) { status.textContent = error.message; }
    finally { org.disabled = save.disabled = false; }
  });
  return panel;
}

$('recovery-inventory-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget, output = $('recovery-inventory-result');
  const submit = form.querySelector('button');
  const requested = form.elements.event.value.trim();
  submit.disabled = true;
  output.replaceChildren(cell('p', '正在核对监控库。', 'hint'));
  try {
    const result = await api('/api/admin/recovery-inventory?' + new URLSearchParams({event: requested}));
    const {inventory, event: incident} = result;
    const labels = {assets:'资产', rules:'告警规则', ruleRevisions:'规则修订', collectionJobs:'采集任务',
      inspectionSchedules:'巡检计划', events:'事件', samples:'采样', hourlyBuckets:'小时汇总', logFiles:'日志文件',
      logRecords:'日志记录', logArchives:'日志原档'};
    output.replaceChildren(cell('p', `PostgreSQL ${inventory.serverVersion} · 架构版本 ${inventory.schemaVersion} · 核对于 ${formatTime(inventory.observedAt)}`),
      cell('p', `采样时间范围 ${formatTime(inventory.sampleFrom)} 至 ${formatTime(inventory.sampleThrough)}`),
      importTable(['核对项', '记录数'], Object.entries(labels).map(([key, label]) => [label, inventory.counts[key]])));
    if (incident) {
      const eventLink = cell('a', '打开原事件', 'monitor-link');
      eventLink.href = '#incidents?' + new URLSearchParams({event: incident.id});
      const sampleRows = incident.samples.slice(0, 100).map(sample => {
        const link = cell('a', '查看原始采样', 'monitor-link');
        link.href = '#sample?' + new URLSearchParams({asset: incident.assetId, sample: sample.id, return: 'incidents?' + new URLSearchParams({event: incident.id})});
        return [sample.id, sample.available ? link : '原始采样缺失'];
      });
      const logRows = incident.logs.slice(0, 100).map(record => {
        const link = cell('a', '查看原始日志', 'monitor-link');
        link.href = '#logs?' + new URLSearchParams({batch: record.batchId, source: record.id, incident: incident.id});
        return [record.id, record.available ? link : record.indexed ? '仅存日志索引' : '日志索引缺失'];
      });
      output.append(cell('p', `事件 ${incident.id} · ${incident.status === 'resolved' ? '已恢复' : '处理中'}`), eventLink);
      if (sampleRows.length || logRows.length) output.append(importTable(['证据 ID', '状态'], [...sampleRows, ...logRows]));
      else output.append(cell('p', '此事件没有已登记的原始采样或日志引用。', 'hint'));
      if (incident.samples.length > 100 || incident.logs.length > 100) output.append(cell('p', '本页每类证据显示前 100 条。', 'hint'));
    } else if (requested) output.append(cell('p', `当前监控库缺少事件 ${requested}。`, 'warning'));
    const download = cell('button', '下载核对清单 JSON', 'ghost small-button');
    download.type = 'button';
    download.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], {type: 'application/json'}));
      const link = cell('a');
      link.href = url; link.download = `dbsphere-recovery-${Date.now()}.json`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    output.append(download);
  } catch (error) { output.replaceChildren(cell('p', error.message, 'warning')); }
  finally { submit.disabled = false; }
});

function historyTierChart(assetId) {
  const panel = cell('details', '', 'settings-details');
  panel.append(cell('summary', '分层历史趋势'));
  const controls = cell('form', '', 'response-form');
  const metric = accessSelect(controls, '指标', 'metric', Object.entries(historyMetrics), ['connections']);
  const period = accessSelect(controls, '时间范围', 'period', [['7', '最近 7 天'], ['30', '最近 30 天'], ['90', '最近 90 天']], ['30']);
  const apply = cell('button', '查看历史', 'ghost'); apply.type = 'submit'; controls.append(apply);
  const output = cell('div');
  panel.append(controls, output);
  let sequence = 0;
  const load = async (start, end) => {
    const request = ++sequence;
    const hour = 3600000;
    const to = end ?? Math.floor(Date.now() / hour) * hour;
    const from = start ?? to - Number(period.value) * 24 * hour;
    const key = metric.value;
    output.replaceChildren(cell('p', '正在读取分层历史。', 'empty'));
    const query = new URLSearchParams({ metric: key, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    try {
      const { buckets, coverage } = await api('/api/assets/' + assetId + '/history-tier?' + query);
      if (!output.isConnected || sequence !== request) return;
      const format = key === 'linuxCpuPercent' ? value => value.toFixed(1) + '%' :
        key.endsWith('Bytes') ? value => (value / (1024 * 1024)).toFixed(1) + ' MiB' :
        value => value.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
      output.replaceChildren(window.DbSphereMonitoring.historyChart(historyMetrics[key], buckets, from, to, format, load));
      if (coverage) {
        const {policy} = coverage;
        output.prepend(cell('p', `覆盖 ${coverage.coveredHours} 小时 · 空白 ${coverage.emptyHours} 小时 · 混合 ${coverage.mixedHours} 小时 · 原始 ${coverage.rawSamples} 条 · 汇总 ${coverage.hourlySamples} 条 · 查询 ${Math.round(coverage.queryMs)} ms`, 'hint'),
          cell('p', policy ? `原始保留 ${policy.rawDays} 天 · 小时汇总保留 ${policy.hourlyDays} 天 · 归档推进至 ${formatTime(policy.archiveThrough)}` : '此指标未配置分层保留。', 'hint'));
      }
    } catch (error) {
      if (sequence === request) output.replaceChildren(cell('p', error.message, 'warning'));
    }
  };
  panel.addEventListener('toggle', () => { if (panel.open && !sequence) void load(); });
  controls.addEventListener('submit', event => { event.preventDefault(); void load(); });
  return panel;
}

const riskMetricLabels = {connections: '连接使用率', capacity: '数据库容量增长', wal: 'WAL 生成速率', recurrence: '重复故障',
  dm8_utilization: '达梦表空间使用率', dm8_replay: '达梦回放差距', kingbase_capacity: '金仓数据库容量', kingbase_replay: '金仓回放差距',
  redis_eviction_rate: 'Redis 淘汰速率', redis_hit_loss: 'Redis 未命中率', etcd_quota: 'etcd 配额使用率', etcd_commit: 'etcd 后端提交延迟'};
const riskStatusLabels = {risk: '达到预警条件', clear: '基线内', planned: '计划变更窗口', insufficient: '采样不足', pending: '待下个窗口核对'};
const riskReasonLabels = {
  threshold_already_reached: '当前值达到预警阈值', rising_towards_threshold: '趋势预计触及预警阈值',
  within_baseline: '当前走势在基线范围内', maintenance_window: '计划变更或维护窗口内暂停判定',
  recent_samples_missing: '近期有效采样不足', seasonal_baseline_missing: '同周期历史样本不足',
  continuous_samples_missing: '相邻时段有效采样不足', similar_failures_this_week: '近七天同类可用性故障达到三次',
  role_changed: '观测期内节点角色变化', single_period_change: '目前只出现一个变化窗口'
};

function riskMetricValue(metric, value) {
  if (!Number.isFinite(value)) return '未采集';
  const units = {capacity:[1024 ** 3,'GiB'],kingbase_capacity:[1024 ** 3,'GiB'],kingbase_replay:[1024 ** 2,'MiB'],
    wal:[1024 ** 2,'MiB/s'],connections:[1,'%'],dm8_utilization:[1,'%'],dm8_replay:[1,'LSN'],
    redis_eviction_rate:[1,'次/s'],redis_hit_loss:[1,'%'],etcd_quota:[1,'%'],etcd_commit:[1,'ms']};
  const unit = units[metric];
  return unit ? `${(value / unit[0]).toFixed(2)} ${unit[1]}` : String(value);
}

function assetRiskPanel(assetId) {
  const panel = cell('details', '', 'settings-details risk-panel');
  panel.append(cell('summary', '风险与历史回测'));
  const output = cell('div', '', 'list');
  panel.append(output);
  let loaded = false;
  const path = '/api/assets/' + assetId + '/risk';
  const load = async () => {
    loaded = true;
    try {
      const state = await api(path);
      output.replaceChildren(cell('p', state.enabled ? '预警通知已启用' : '影子预警 · 仅在工作台展示', 'hint'));
      if (currentRole === 'admin') {
        const control = cell('button', state.enabled ? '切换为影子预警' : '启用预警通知', 'ghost small-button');
        control.type = 'button'; control.disabled = !state.enabled && !state.reviewed;
        control.addEventListener('click', async () => {
          try { await api(path + '/mode', 'PUT', {enabled: !state.enabled}); await load(); }
          catch (error) { notice(error.message, true); }
        });
        output.append(control);
        const settings = cell('form', '', 'incident-dependency-filters');
        const field = (name, type, value) => {
          const label = cell('label', name);
          const input = cell('input', ''); input.type = type; input.value = value; input.required = true;
          if (type === 'number') { input.min = 0; input.max = 23; input.step = 1; }
          label.append(input); settings.append(label);
          return input;
        };
        const timezone = field('基线时区', 'text', state.profile.timeZone);
        const start = field('业务开始小时', 'number', state.profile.businessStartHour);
        const end = field('业务结束小时', 'number', state.profile.businessEndHour);
        const save = cell('button', '保存基线时段', 'ghost small-button'); save.type = 'submit';
        settings.append(save);
        settings.addEventListener('submit', async event => {
          event.preventDefault(); save.disabled = true;
          try {
            await api(path + '/profile', 'PUT', {timeZone:timezone.value.trim(), businessStartHour:Number(start.value), businessEndHour:Number(end.value)});
            await load();
          } catch (error) { notice(error.message, true); }
          finally { save.disabled = false; }
        });
        output.append(settings, cell('small', '业务时段按工作日计算。起止小时相同表示全天。修改后恢复影子预警，待新基线复核。'));
      }
      if (!state.assessments.length) output.append(cell('p', '等待收集风险基线的历史采样。', 'empty'));
      const latest = state.assessments[0]?.evaluatedAt;
      for (const item of state.assessments) {
        const forecast = item.forecast;
        if (item.evaluatedAt !== latest && (item.mode !== 'shadow' || item.review || state.enabled)) continue;
        const row = cell('article', '', 'evidence');
        row.append(cell('strong', riskMetricLabels[forecast.metric] + ' · ' + riskStatusLabels[forecast.status]),
          cell('p', formatTime(item.evaluatedAt) + ' · ' + riskReasonLabels[forecast.reason]));
        const role = {primary:'主库',standby:'备库',standalone:'单实例',master:'主节点',replica:'副本',leader:'Leader',follower:'Follower'}[forecast.role];
        const period = {business:'业务时段',off_hours:'非业务时段',weekend:'周末'}[forecast.period];
        const context = [role,period,forecast.timeZone,forecast.baselineHours > 0 && `${forecast.baselineHours} 个基线小时`].filter(Boolean);
        if (context.length) row.append(cell('small', context.join(' · ')));
        if (['risk','clear','pending'].includes(forecast.status)) {
          const values = ['观测 ' + riskMetricValue(forecast.metric, forecast.observed), '阈值 ' + riskMetricValue(forecast.metric, forecast.threshold)];
          if (forecast.horizonHours) values.push(forecast.horizonHours + ' 小时内预计 ' + riskMetricValue(forecast.metric, forecast.projected));
          if (forecast.leadMinutes > 0) values.push('预计提前 ' + forecast.leadMinutes + ' 分钟');
          row.append(cell('p', values.join(' · ')));
        }
        if (forecast.sampleId) row.append(replaySampleLink(assetId, forecast.sampleId));
        if (item.eventId || forecast.sourceEventId) {
          const event = cell('a', '打开关联事件', 'monitor-link');
          event.href = '/#incidents?event=' + (item.eventId || forecast.sourceEventId);
          row.append(document.createTextNode(' · '), event);
        }
        if (item.review) row.append(cell('p', item.reviewer + ' · ' + (item.review === 'confirmed' ? '确认预警' : '标记误报'), 'hint'));
        if (item.profileCurrent !== false && item.mode === 'shadow' && forecast.status === 'risk' && !item.review && ['admin', 'operator'].includes(currentRole)) {
          const actions = cell('div', '', 'actions');
          for (const [verdict,label] of [['confirmed','确认影子预警'],['false_positive','标记为误报']]) {
            const button = cell('button', label, 'ghost small-button'); button.type = 'button';
            button.addEventListener('click', async () => {
              try { await api(path + '/review', 'POST', {observationId:item.id, verdict}); await load(); }
              catch (error) { notice(error.message, true); }
            });
            actions.append(button);
          }
          row.append(actions);
        }
        output.append(row);
      }
      const backtest = cell('button', '运行近 7 天回测', 'ghost small-button');
      backtest.type = 'button';
      const report = cell('div');
      backtest.addEventListener('click', async () => {
        backtest.disabled = true;
        try {
          const {metrics} = await api(path + '/backtest');
          const table = cell('div', '', 'monitor-table');
          table.append(importTable(['指标','可评估','证据不足','命中','误报','漏报','先导中位（分钟）'],
            metrics.map(item => [riskMetricLabels[item.metric],item.evaluated,item.unknown,item.truePositive,
              item.falsePositive,item.falseNegative,item.truePositive ? item.medianLeadMinutes : '—'])));
          report.replaceChildren(table);
        } catch (error) { report.replaceChildren(cell('p', error.message, 'warning')); }
        finally { backtest.disabled = false; }
      });
      output.append(backtest,report);
    } catch (error) { output.replaceChildren(cell('p', error.message, 'warning')); }
  };
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  return panel;
}

async function loadPlatformStatus() {
  const target = $('platform-status-detail');
  try {
    const { replicas, maintenance } = await api('/api/admin/platform');
    const owner = replicas.find(replica => replica.id === maintenance?.owner);
    target.replaceChildren(cell('p', maintenance ? `维护主节点 ${owner?.name || maintenance.owner} · 第 ${maintenance.generation} 任 · 租约到期 ${formatTime(maintenance.leaseUntil)}` : '等待选出维护主节点。', 'hint'));
    if (replicas.length) {
      const table = cell('div', '', 'monitor-table');
      table.append(importTable(['副本', '运行状态', '自动采集', '本进程采集轮次', '最近心跳'], replicas.map(replica => [
        `${replica.name} · ${replica.id.slice(0, 8)}`, replica.online ? '在线' : '离线',
        replica.collector ? '启用' : '关闭', replica.completedCycles, formatTime(replica.seenAt)
      ])));
      target.append(table);
    } else target.append(cell('p', '尚无平台注册记录。', 'empty'));
  } catch (error) { target.replaceChildren(cell('p', error.message, 'warning')); }
}

function renderCollectorStatus(status) {
  const target = $('collector-status-detail');
  if (!status) { target.replaceChildren(cell('p', '当前进程的采集状态暂时不可用。', 'warning')); return; }
  let summary = target.querySelector('.collector-summary');
  if (!summary) {
    summary = cell('div', '', 'collector-summary');
    target.replaceChildren(summary);
  }
  summary.replaceChildren();
  const labels = { disabled: '自动采集已关闭', starting: '等待首轮采集', running: '正在采集',
    overdue: '本轮已超过两个采集周期', healthy: '采集循环正常',
    degraded: '最近一轮有采集器错误', stalled: '采集循环未按周期推进' };
  summary.append(cell('p', labels[status.state] ?? '状态未知',
    ['overdue', 'degraded', 'stalled'].includes(status.state) ? 'warning' : 'hint'));
  const grid = document.createElement('div'); grid.className = 'metric-grid';
  for (const [label, value] of [
    ['采集周期 / 并发', `${status.intervalSeconds} 秒 / ${status.workerLimit} 个`],
    ['进程启动', formatTime(status.processStartedAt)],
    ['当前轮开始', status.activeStartedAt ? formatTime(status.activeStartedAt) : '未运行'],
    ['最近一轮开始', formatTime(status.cycleStartedAt)],
    ['最近一轮结束', formatTime(status.cycleFinishedAt)],
    ['最近一轮耗时', status.cycleFinishedAt ? `${status.cycleDurationMs} ms` : '尚无结果'],
    ['本进程完成轮次', status.completedCycles],
    ['最近一轮选中 / 实际处理', `${status.cycle?.selected ?? 0} / ${status.cycle?.processed ?? 0}`],
    ['最近一轮目标失败', status.cycle?.targetFailures ?? 0],
    ['最近一轮执行错误', status.cycle?.collectorErrors ?? 0]
  ]) {
    const box = document.createElement('div'); box.append(cell('span', label), cell('strong', String(value))); grid.append(box);
  }
  summary.append(grid);
  if (status.cycle?.dueScanFailed) summary.append(cell('p', '最近一轮未能读取待采集资产。', 'warning'));
  if (status.cycle?.atBatchLimit) summary.append(cell('p', `最近一轮领取了 ${status.batchLimit} 个任务。`, 'hint'));
  summary.append(cell('p', '轮次统计来自当前进程的常规采集队列。所有副本的任务、租约和重试记录保存在 PostgreSQL 18。', 'hint'));
  if (summary.nextElementSibling) return;
  const engines = {postgres:'PostgreSQL',highgo:'瀚高',mysql:'MySQL 8.4',mariadb:'MariaDB 11.4',greatsql:'GreatSQL 8.0',dm8:'达梦 DM8',kingbase:'金仓 V9',opengauss:'openGauss',redis:'Redis',etcd:'etcd'};
  const runtimes = {linux:'Linux',k8s:'Kubernetes',managed:'托管'};
  const queue = cell('div', '', 'monitor-table');
  queue.setAttribute('aria-live', 'polite');
  const loadQueue = cell('button', '查看采集队列', 'ghost small-button');
  loadQueue.addEventListener('click', async () => {
    loadQueue.disabled = true;
    try {
      const { counts, jobs } = await api('/api/admin/collector/queue');
      const labels = { due: '到期', delayed: '调度延迟', missing: '尚无采样', running: '正在采集', backoff: '退避重试', scheduled: '已排期' };
      const outcomes = { ok: '采样成功', target_error: '目标采集失败', execution_error: '采集器执行失败' };
      queue.replaceChildren(cell('p', Object.entries(labels).map(([key, label]) => `${label} ${counts[key]}`).join(' · '), 'hint'));
      if (jobs.length) queue.append(importTable(['实例', '引擎', '调度状态', '最近结果', '下次到期', '租约截止', '连续失败', '权限缺口', '采样'], jobs.map(job => [
        collectionHistoryLink(job.assetId, job.name), engines[job.engine] || job.engine, [labels[job.state], job.isolated ? '隔离队列' : ''].filter(Boolean).join(' · '), outcomes[job.outcome] ?? '待执行',
        formatTime(job.dueAt), formatTime(job.leaseUntil), job.failures, job.permissionGaps ?? '未核对',
        job.lastSampleId ? replaySampleLink(job.assetId, job.lastSampleId) : '—'
      ])));
      if (counts.total > jobs.length) queue.append(cell('p', `显示优先级最高的 ${jobs.length} 个任务，共 ${counts.total} 个。`, 'hint'));
    } catch (error) { queue.replaceChildren(cell('p', error.message, 'warning')); }
    finally { loadQueue.disabled = false; }
  });
  target.append(loadQueue, queue);
  const loadTrend = cell('button', '查看小时汇总进度', 'ghost small-button');
  const trendReport = cell('p', '', 'hint');
  trendReport.setAttribute('aria-live', 'polite');
  loadTrend.addEventListener('click', async () => {
    loadTrend.disabled = true;
    try {
      const trend = await api('/api/admin/collector/hourly-trends');
      const window = trend.from === trend.through ? '等待首次计算' : `${formatTime(trend.from)} 至 ${formatTime(trend.through)}`;
      trendReport.textContent = `小时汇总 · ${window} · 待补算 ${trend.pendingHours} 小时 · 待重算 ${trend.dirtyHours} 小时`;
    } catch (error) { trendReport.textContent = error.message; }
    finally { loadTrend.disabled = false; }
  });
  target.append(loadTrend, trendReport);
  const loadCoverage = cell('button', '查看采集覆盖与耗时', 'ghost small-button');
  const report = cell('section', '', 'collector-fleet-report');
  report.setAttribute('aria-live', 'polite');
  loadCoverage.addEventListener('click', async () => {
    loadCoverage.disabled = true;
    try {
      const coverage = await api('/api/admin/collector/health');
      report.replaceChildren(cell('h3', '采集健康'), cell('p', `距最近一次成功采样 ${coverage.freshnessSeconds} 秒内计为有效。P95 采用各实例最近一次调度结果。`, 'hint'));
      const cards = cell('div', '', 'collector-fleet-cards');
      const ms = (value, count) => value == null ? '待采样' : `${value} ms · ${count} 个实例`;
      for (const group of coverage.groups) {
        const card = cell('article', '', 'collector-fleet-card');
        const name = [engines[group.engine] || group.engine, runtimes[group.source], group.site, group.organization].filter(Boolean).join(' · ');
        const ratio = cell('progress', ''); ratio.max = group.targets; ratio.value = group.fresh;
        ratio.setAttribute('aria-label', `${name} 近期采样覆盖`);
        card.append(cell('h4', name), cell('strong', `${group.fresh} / ${group.targets} 近期成功`), ratio,
          cell('p', `逾期 ${group.overdue} · 运行中 ${group.collecting} · 退避 ${group.backoff} · 隔离 ${group.isolated}`),
          cell('p', `目标失败 ${group.failed} · 采集器错误 ${group.executionErrors} · 权限受限 ${group.permissionLimited}/${group.permissionChecked}`),
          importTable(['最近时延','P95'], [['排队',ms(group.queueP95Ms,group.timedTargets)],['目标查询',ms(group.queryP95Ms,group.queryTargets)],
            ['PG18 写入事务',ms(group.storeP95Ms,group.storeTargets)]]),
          cell('small', `最新样本 ${formatTime(group.latestSampleAt)}`));
        if (!group.remote && group.completedTargets != null) {
          const status = group.completedTargets
            ? `最近已完成采集成功 ${group.successfulTargets}/${group.completedTargets}` : '等待已完成的采集';
          card.append(cell('p', status), cell('p',
            `引擎并发上限 ${group.engineLimit ?? '默认'} · 站点并发上限 ${group.siteLimit ?? '默认'}`));
        }
        cards.append(card);
      }
      if (cards.children.length) report.append(cards);
      else report.append(cell('p', '当前组织没有待采集数据库。', 'hint'));
    } catch (error) { report.replaceChildren(cell('p', error.message, 'warning')); }
    finally { loadCoverage.disabled = false; }
  });
  target.append(loadCoverage, report);
  const daily = cell('button', '查看近 7 天采集覆盖', 'ghost small-button');
  const dailyReport = cell('div', '', 'monitor-table');
  dailyReport.setAttribute('aria-live', 'polite');
  daily.addEventListener('click', async () => {
    daily.disabled = true;
    try {
      const coverage = await api('/api/admin/collector/coverage');
      const rows = coverage.days.map(day => [day.day.slice(0, 10), day.observed, day.samples, day.postgresOK,
        day.samples ? `${(100 * day.failed / day.samples).toFixed(1)}%` : '无样本', `${(day.sampleBytes / 1048576).toFixed(2)} MiB`]);
      dailyReport.replaceChildren(importTable(['日期 UTC', '覆盖资产', '采样数', 'PG 有效采样', '失败占比', '指标载荷'], rows));
    } catch (error) { dailyReport.replaceChildren(cell('p', error.message, 'warning')); }
    finally { daily.disabled = false; }
  });
  target.append(daily, dailyReport);
}

function renderRules(rules) {
  const list = $('rule-list'); list.replaceChildren();
  for (const rule of rules) {
    const details = document.createElement('details'); details.className = 'rule-card';
    details.append(cell('summary', `${rule.enabled ? '启用' : '停用'} · ${rule.title} · ${rule.metric} ${rule.operator} ${formatAlertValue(rule.metric, rule.threshold)} · 触发 ${rule.durationSeconds}s · 恢复 ${rule.recoverySeconds || 0}s`));
    if (rule.editable === false) {
      details.append(cell('p', 'Go 采集器尚未接入此规则；历史配置可查看，暂不能修改。', 'warning'));
      list.append(details);
      continue;
    }
    const form = document.createElement('form'); form.className = 'rule-form';
    const threshold = document.createElement('input'); threshold.type = 'number'; threshold.step = 'any'; threshold.min = '0';
    threshold.value = rule.metric === growthMetric ? Number(rule.threshold) / (1024 ** 3) : rule.threshold;
    threshold.required = true;
    const duration = document.createElement('input'); duration.type = 'number'; duration.step = '1'; duration.min = '0'; duration.max = '86400'; duration.value = rule.durationSeconds; duration.required = true;
    const recovery = duration.cloneNode(); recovery.value = rule.recoverySeconds || 0;
    const severity = document.createElement('select');
    for (const value of ['info', 'warning', 'critical']) {
      const option = document.createElement('option'); option.value = value; option.textContent = value;
      severity.append(option);
    }
    severity.value = rule.severity;
    const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.checked = rule.enabled;
    const rulePatch = () => ({threshold: Number(threshold.value) * (rule.metric === growthMetric ? 1024 ** 3 : 1),
      durationSeconds: Number(duration.value), recoverySeconds: Number(recovery.value), severity: severity.value, enabled: enabled.checked});
    for (const [label, input] of [[rule.metric === growthMetric ? '阈值（GiB/日）' : '阈值', threshold], ['触发持续秒数', duration],
      ['恢复持续秒数', recovery], ['级别', severity], ['启用', enabled]]) {
      const wrapper = document.createElement('label'); wrapper.append(cell('span', label), input); form.append(wrapper);
    }
    const save = cell('button', '保存规则', 'small-button'); save.type = 'submit'; form.append(save);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      try {
        await api(`/api/alert-rules/${rule.id}`, 'PATCH', rulePatch());
        notice(`${rule.title} 已更新；新配置将在下次采样时生效。`);
        document.activeElement?.blur(); await refresh();
      } catch (error) { notice(error.message, true); }
    });
    details.append(form);
    if (currentRole === 'admin' && rule.metric !== 'collector.missed_intervals') details.append(alertReplayPanel(rule, rulePatch, form));
    list.append(details);
  }
}

function alertReplayPanel(rule, draftPatch, ruleForm) {
  const panel = cell('details', '', 'evidence');
  panel.append(cell('summary', '历史回放与分批启用'));
  const form = cell('form', '', 'rule-form');
  const asset = cell('select');
  for (const row of allAssets.filter(item => ['linux', 'managed', 'k8s'].includes(item.runtime))) {
    const option = cell('option', row.name); option.value = row.id; asset.append(option);
  }
  const localTime = value => new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const dateField = value => {
    const input = cell('input'); input.type = 'datetime-local'; input.required = true; input.value = localTime(value); return input;
  };
  const from = dateField(Date.now() - 3600000), to = dateField(Date.now());
  for (const [name, input] of [['回放资产', asset], ['开始（本地时间）', from], ['结束（本地时间）', to]]) {
    const label = cell('label', name); label.append(input); form.append(label);
  }
  const replay = cell('button', '预览回放', 'small-button'); replay.type = 'submit';
  const save = cell('button', '保存为影子修订', 'small-button'); save.type = 'button'; save.disabled = true;
  const output = cell('div', '', 'monitor-table'), history = cell('div', '', 'list');
  form.append(replay, save);
  panel.append(form, output, history);
  let preview;
  const route = () => `/api/assets/${asset.value}/alert-rules/${rule.id}`;
  const request = () => ({from: new Date(from.value).toISOString(), to: new Date(to.value).toISOString(), patch: draftPatch()});
  const showError = (target, error) => target.replaceChildren(cell('p', error.message, 'warning'));
  const invalidate = () => { preview = undefined; save.disabled = true; };
  form.addEventListener('input', invalidate);
  ruleForm.addEventListener('input', invalidate);
  const run = async persist => {
    if (!asset.value || !form.reportValidity() || !ruleForm.reportValidity()) return;
    replay.disabled = save.disabled = true;
    try {
      const input = request();
      const snapshot = JSON.stringify(input);
      const base = route();
      if (persist && preview !== `${base}:${snapshot}`) {
        output.replaceChildren(cell('p', '规则或时间窗已修改，请重新预览。', 'hint'));
        return;
      }
      const result = await api(`${base}/${persist ? 'revisions' : 'replay'}`, 'POST', input);
      if (base !== route() || snapshot !== JSON.stringify(request())) return;
      renderAlertReplay(output, result.replay, asset.value);
      preview = persist ? undefined : `${base}:${snapshot}`;
      if (persist) await loadHistory();
    } catch (error) { invalidate(); showError(output, error); }
    finally { replay.disabled = false; save.disabled = !preview; }
  };
  form.addEventListener('submit', event => { event.preventDefault(); void run(false); });
  save.addEventListener('click', () => void run(true));
  const loadHistory = async () => {
    if (!asset.value) return;
    const base = route(), assetId = asset.value;
    try {
      const {revisions} = await api(`${base}/revisions`);
      if (base !== route()) return;
      history.replaceChildren();
      for (const revision of revisions) {
        const item = cell('details', '', 'evidence');
        const status = revision.active ? '已启用' : revision.appliedAt ? '已替换' : revision.reviewed ? '已复核' : '影子观察';
        item.append(cell('summary', `${status} · ${formatTime(revision.createdAt)} · ${revision.createdBy}`));
        const content = cell('div', '', 'monitor-table');
        renderAlertReplay(content, revision.replay, assetId);
        item.append(content, cell('p', `有效影子采样 ${revision.shadowCount} 条${revision.shadowTransition ? ' · ' + (alertReplayChanges[revision.shadowTransition] || revision.shadowTransition) : ''}`));
        if (revision.shadowSampleId) item.append(alertReplaySample(assetId, revision.shadowSampleId, '查看影子原始采样'));
        if (revision.reviewed) item.append(cell('p', `${revision.reviewedBy} · ${revision.reviewNote}`));
        const action = async payload => {
          try { await api(`${base}/revisions/${revision.id}`, 'POST', payload); await loadHistory(); }
          catch (error) { notice(error.message, true); }
        };
        if (!revision.reviewed) {
          const review = cell('form', '', 'rule-form');
          const label = cell('label', '复核结论');
          const note = cell('input'); note.required = true; note.maxLength = 300; label.append(note);
          review.append(label, cell('button', '保存复核', 'small-button'));
          review.addEventListener('submit', event => { event.preventDefault(); void action({action:'review', note:note.value}); });
          item.append(review);
        } else if (!revision.appliedAt && revision.shadowCount > 0) {
          for (const [scope, name] of [['asset', '仅对本资产启用'], ['organization', '对所属组织启用']]) {
            const activate = cell('button', name, 'small-button'); activate.type = 'button';
            activate.addEventListener('click', () => { if (confirm(name + '此规则修订？')) void action({action:'enable', scope}); });
            item.append(activate);
          }
        } else if (revision.active) {
          const revert = cell('button', '停止此修订', 'small-button'); revert.type = 'button';
          revert.addEventListener('click', () => {
            if (confirm('停止此修订后，后续告警将使用该范围的上一级生效规则。')) void action({action:'revert'});
          });
          item.append(revert);
        }
        history.append(item);
      }
    } catch (error) { if (base === route()) showError(history, error); }
  };
  asset.addEventListener('change', () => { output.replaceChildren(); void loadHistory(); });
  panel.addEventListener('toggle', () => { if (panel.open) void loadHistory(); });
  if (!asset.options.length) { replay.disabled = true; panel.append(cell('p', '需要可访问的 PostgreSQL 资产。', 'hint')); }
  return panel;
}

const alertReplayChanges = {added:'新增触发', omitted:'遗漏触发', earlier:'提前', later:'延迟', same_time:'同一采样触发',
  firing:'进入告警', recovered:'恢复', signal_missing:'读数缺采', recovery_pending:'等待恢复确认', recovery_cancelled:'恢复期再次异常'};

function alertReplaySample(asset, sample, label) {
  const link = cell('a', label, 'monitor-link');
  link.href = '#sample?' + new URLSearchParams({asset, sample, return:'alerts'});
  return link;
}

function renderAlertReplay(target, result, asset) {
  const ruleText = rule => `v${rule.version} · ${rule.enabled ? '启用' : '停用'} · ${rule.operator} ${formatAlertValue(rule.metric, rule.threshold)} · 触发 ${rule.durationSeconds} 秒 · 恢复 ${rule.recoverySeconds || 0} 秒`;
  target.replaceChildren(cell('p', `${formatTime(result.from)} – ${formatTime(result.to)} · ${result.samples} 条原始采样 · 缺读数 ${result.missingSignals} · 静默窗内 ${result.silencedSamples}`),
    cell('p', `生效规则 ${ruleText(result.current)}`), cell('p', `拟修改规则 ${ruleText(result.proposed)}`));
  if (!result.comparisons.length) { target.append(cell('p', '此时间窗内没有模拟触发。', 'hint')); return; }
  const episodeCell = episode => {
    if (!episode) return '—';
    const item = cell('div');
    item.append(cell('p', `${formatTime(episode.firingAt)} · 读数 ${episode.firingValue}${episode.suppressed ? ' · 触发时静默' : ''}`),
      alertReplaySample(asset, episode.firingSampleId, '触发采样'));
    if (episode.notifyAt && episode.suppressed) item.append(cell('p', `静默结束后可通知 ${formatTime(episode.notifyAt)}`));
    if (episode.recoveredAt) item.append(cell('p', `恢复 ${formatTime(episode.recoveredAt)} · ${episode.recoverySeconds} 秒`),
      alertReplaySample(asset, episode.recoverySampleId, '恢复采样'));
    else item.append(cell('p', '窗内未观察到恢复'));
    return item;
  };
  target.append(importTable(['差异', '生效规则', '拟修改规则'], result.comparisons.map(change => [
    `${alertReplayChanges[change.state]}${change.shiftSeconds ? ' ' + Math.abs(change.shiftSeconds) + ' 秒' : ''}`,
    episodeCell(change.current), episodeCell(change.proposed)
  ])));
}

function importTable(headings, rows) {
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const label of headings) {
    const field = cell('th', label); field.scope = 'col'; head.append(field);
  }
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) {
      const field = row.insertCell();
      if (value instanceof Node) field.append(value); else field.textContent = value;
    }
  }
  return table;
}

function setupAssetImport() {
  const form = $('asset-import-form'), apply = $('asset-import-apply'), probe = $('asset-import-probe');
  const output = $('asset-import-plan'), results = $('asset-import-results'), status = $('asset-import-status');
  const download = $('asset-import-export');
  const panel = $('asset-import-panel'), batches = $('asset-import-batches'), more = $('asset-import-more');
  const recheck = $('asset-import-recheck'), progress = $('asset-import-progress');
  const reportButton = $('asset-import-report'), supportButton = $('asset-import-support');
  const supportPanel = $('asset-import-support-panel'), supportPreview = $('asset-import-support-preview');
  const supportDownload = $('asset-import-support-download'), supportEvent = $('asset-import-support-event');
  const cnpgForm = $('cnpg-preview-form'), cnpgResults = $('cnpg-preview-results'), cnpgFill = $('cnpg-preview-fill');
  const batchRoot = '/api/assets/import/batches';
  let plan, batch, batchRequest = 0, nextBatch = '', checking = false, applying = false, loadingBatch = false, nextExport = '', exportPage = 1;
  let cnpgCandidates = [], supportRequest = 0;
  cnpgForm.addEventListener('submit', async event => {
    event.preventDefault();
    cnpgFill.hidden = true;
    const context = cnpgForm.elements.context.value.trim(), namespace = cnpgForm.elements.namespace.value.trim();
    const submit = event.submitter;
    if (submit) submit.disabled = true;
    cnpgResults.replaceChildren(cell('p', '正在读取 CloudNativePG Cluster', 'hint'));
    try {
      const result = await api(`/api/assets/import/cloudnativepg?${new URLSearchParams({context, namespace})}`);
      if (result.status !== 'ok') throw Error(result.reason || '集群观测暂不可用');
      cnpgCandidates = result.clusters.filter(cluster => cluster.readWriteService).map(cluster => ({
        name: cluster.name, host: `${cluster.readWriteService}.${namespace}.svc`, port: 5432, database: 'postgres',
        runtime: 'k8s', clusterName: cluster.name, k8sCluster: context, namespace, workload: cluster.name
      }));
      cnpgResults.replaceChildren();
      if (result.clusters.length) cnpgResults.append(importTable(['名称', 'Cluster UID', '主库 / 目标', '就绪实例', '读写 Service', '阶段'],
        result.clusters.map(cluster => [cluster.name, cluster.uid, `${cluster.currentPrimary || '未知'} / ${cluster.targetPrimary || '未知'}`,
          `${cluster.readyInstances ?? '—'} / ${cluster.instanceCount ?? '—'}`, cluster.readWriteService || '—', cluster.phase || '未知'])));
      else cnpgResults.append(cell('p', '该命名空间没有可读取的 CloudNativePG 集群。', 'hint'));
      if (result.truncated) cnpgResults.append(cell('p', '显示当前命名空间的前 100 个 Cluster。', 'hint'));
      cnpgFill.hidden = !cnpgCandidates.length;
    } catch (error) { cnpgResults.replaceChildren(cell('p', error.message, 'warning')); }
    finally { if (submit) submit.disabled = false; }
  });
  cnpgFill.addEventListener('click', () => {
    form.elements.format.value = 'yaml';
    form.elements.content.value = JSON.stringify({assets: cnpgCandidates}, null, 2);
    form.elements.discover.checked = true;
    form.dispatchEvent(new Event('input'));
    form.elements.content.focus();
  });
  const payload = () => ({ format: form.elements.format.value, content: form.elements.content.value,
    username: form.elements.username.value.trim(), credentialRef: form.elements.credentialRef.value.trim(),
    discover: form.elements.discover.checked });
  const labels = { create: '新增', update: '更新', unchanged: '保持', conflict: '冲突', invalid: '无效' };
  const print = response => output.replaceChildren(importTable(['资产', '数据库目标', '变更', '核对项'], response.rows.map(row => {
    const discovery = row.discovery;
    const location = discovery?.status === 'observed'
      ? `${discovery.namespace}/${discovery.pod} · ${discovery.port} ${discovery.portDeclared ? '已声明' : '未声明'}`
      : discovery ? `${discovery.namespace || '未知命名空间'} · 未取得 Kubernetes 观测` : '';
    return [row.name || `第 ${row.index} 项`, row.endpoint, labels[row.action],
      [row.reason, row.changes?.join('、'), location,
        discovery?.workloadIdentity?.operator && `CloudNativePG · ${discovery.workloadIdentity.uid}`].filter(Boolean).join(' · ')];
  })));
  form.addEventListener('input', () => { plan = null; apply.disabled = true; output.replaceChildren(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = payload();
    if (applying || checking) return;
    plan = null;
    apply.disabled = true;
    status.textContent = '正在预览清单';
    try {
      const response = await api('/api/assets/import/preview', 'POST', input);
      if (JSON.stringify(input) !== JSON.stringify(payload())) { status.textContent = '清单已修改，请重新预览'; return; }
      const random = crypto.getRandomValues(new Uint8Array(16));
      random[6] = (random[6] & 15) | 64;
      random[8] = (random[8] & 63) | 128;
      const hex = [...random].map(value => value.toString(16).padStart(2, '0')).join('');
      const batchId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
      plan = { ...input, revision: response.revision, batchId };
      print(response);
      apply.disabled = !response.canApply;
      status.textContent = `${response.rows.length} 项 · ${response.canApply ? '可应用' : '请修正冲突或无效项'}`;
    } catch (error) { status.textContent = error.message; }
  });
  apply.addEventListener('click', async () => {
    if (!plan || applying || checking) return;
    const submitted = plan;
    applying = true;
    apply.disabled = true;
    try {
      const response = await api('/api/assets/import/apply', 'POST', submitted);
      plan = null;
      print(response);
      nextExport = ''; exportPage = 1; download.textContent = '导出 YAML';
      status.textContent = `已应用 ${response.rows.length} 项`;
      await openBatch(response.batchId);
      await refresh();
    } catch (error) {
      if (error.status === 409 || error.status === 400) plan = null;
      status.textContent = error.message;
    } finally {
      applying = false;
      apply.disabled = !plan;
    }
  });
  const pending = item => item.available && !item.lastAttemptAt;
  const needsRecheck = item => item.available && item.lastAttemptAt && item.latestReport?.status !== 'ready';
  function batchSampleLink(assetId, sampleId) {
    return '#sample?' + new URLSearchParams({asset: assetId, sample: sampleId, return: `assets?batch=${batch.id}`});
  }
  function acceptanceSummary(includeNames) {
    const runtimes = ['linux', 'k8s', 'managed', 'mysql', 'mariadb', 'greatsql', 'sqlserver', 'oracle', 'oceanbase', 'tidb', 'mongodb', 'clickhouse', 'doris', 'gbase', 'dm8', 'kingbase', 'opengauss', 'redis', 'etcd'];
    const buildReport = (item, report) => {
      if (!report) return null;
      const result = {
        status: Object.hasOwn(readinessStates, report.status) ? report.status : 'unknown',
        versionNum: Number.isSafeInteger(report.versionNum) && report.versionNum > 0 ? report.versionNum : null,
        product: report.product === 'highgo' ? 'highgo' : null,
        sampledAt: Number.isFinite(Date.parse(report.sampledAt)) ? new Date(report.sampledAt).toISOString() : null,
        sampleId: sampleUUID.test(report.sampleId || '') ? report.sampleId : null,
        checks: (report.checks || []).filter(check => Object.hasOwn(readinessLabels, check.key)).map(check => ({
          key: check.key,
          status: Object.hasOwn(readinessStates, check.status) ? check.status : 'unknown',
          action: Object.hasOwn(readinessActions, check.action) ? check.action : null
        }))
      };
      if (includeNames && item.available && result.sampleId) result.sampleLink = batchSampleLink(item.assetId, result.sampleId);
      return result;
    };
    return {
      schemaVersion: 1,
      type: includeNames ? 'asset-batch-acceptance' : 'asset-batch-support',
      dbsphereVersion: workspaceData.runtime?.version || null,
      batchId: batch.id,
      items: batch.items.map(item => ({
        ...(includeNames ? {name: item.name, assetId: item.assetId} : {}),
        runtime: runtimes.includes(item.runtime) ? item.runtime : 'unknown',
        available: item.available,
        first: buildReport(item, item.firstReport),
        latest: buildReport(item, item.latestReport)
      }))
    };
  }
  function downloadBatchJSON(name, text) {
    const url = URL.createObjectURL(new Blob([text], {type: 'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  reportButton.addEventListener('click', () => {
    if (!batch || checking || loadingBatch) return;
    downloadBatchJSON(`dbsphere-acceptance-${batch.id}.json`, JSON.stringify(acceptanceSummary(true), null, 2));
  });
  function clearSupportPreview() {
    supportRequest++;
    supportPanel.hidden = true;
    supportPanel.open = false;
    supportPreview.textContent = '';
  }
  supportEvent.addEventListener('input', clearSupportPreview);
  supportButton.addEventListener('click', async () => {
    if (!batch || checking || loadingBatch) return;
    clearSupportPreview();
    const request = supportRequest, owner = csrf;
    const report = acceptanceSummary(false), id = supportEvent.value.trim().toLowerCase();
    try {
      if (id) {
        if (!sampleUUID.test(id)) throw Error('请填写有效的事件 ID。');
        const {event} = await api(`/api/events/${id}`);
        if (request !== supportRequest || owner !== csrf) return;
        if (event?.id !== id || !batch.items.some(item => item.available && item.assetId === event.assetId)) {
          throw Error('该事件不属于当前批次中的可用资产。');
        }
        const evidenceKinds = ['collection_error', 'collection_recovered', 'alert_firing', 'alert_recovered', 'recovery_verified'];
        const evidence = Array.isArray(event.evidence) ? event.evidence : [];
        report.event = { id, status: ['open', 'resolved'].includes(event.status) ? event.status : 'unknown',
          evidenceKinds: evidenceKinds.filter(kind => evidence.some(item => item.kind === kind)) };
      }
      supportPreview.textContent = JSON.stringify(report, null, 2);
      supportPanel.hidden = false;
      supportPanel.open = true;
    } catch (error) {
      if (request === supportRequest && owner === csrf) showError(error);
    }
  });
  supportDownload.addEventListener('click', () => {
    if (!batch || checking || loadingBatch || supportPanel.hidden) return;
    downloadBatchJSON(`dbsphere-support-${batch.id}.json`, supportPreview.textContent);
  });
  function renderBatch() {
    const items = batch?.items || [];
    probe.hidden = !items.some(pending);
    recheck.hidden = !items.some(needsRecheck);
    probe.disabled = recheck.disabled = checking || loadingBatch;
    batches.disabled = more.disabled = checking;
    reportButton.disabled = supportButton.disabled = !batch || checking || loadingBatch;
    clearSupportPreview();
    supportEvent.disabled = !batch || checking || loadingBatch;
    if (!batch) { results.replaceChildren(); return; }
    const rows = items.map(item => {
      const current = item.latestReport;
      const currentStatus = !item.available ? '资产已删除' :
        readinessStates[current?.status] || (item.lastAttemptAt ? '未取得体检报告' : readinessStates.waiting);
      const evidence = cell('div', '', 'actions');
      if (item.available && item.firstReport?.sampleId) {
        const link = cell('a', '首采原始采样', 'monitor-link');
        link.href = batchSampleLink(item.assetId, item.firstReport.sampleId);
        evidence.append(link);
      }
      if (item.available && current?.sampleId && current.sampleId !== item.firstReport?.sampleId) {
        const link = cell('a', '复检原始采样', 'monitor-link');
        link.href = batchSampleLink(item.assetId, current.sampleId);
        evidence.append(link);
      }
      const details = cell('div');
      const action = current?.checks.find(check => ['failed', 'limited', 'unknown'].includes(check.status) && check.action);
      if (action) details.append(cell('p', readinessActions[action.action] || currentStatus));
      if (current) details.append(readinessPanel(item.available ? current : {...current, sampleId: null}));
      if (item.available && currentStatus !== readinessStates.ready && item.lastAttemptAt) {
        const edit = cell('button', '编辑原资产', 'ghost small-button');
        edit.type = 'button';
        edit.disabled = checking;
        edit.addEventListener('click', async () => {
          try { editAsset((await api(`/api/assets/${item.assetId}`)).asset); }
          catch (error) { notice(error.message, true); }
        });
        evidence.append(edit);
      }
      return [item.name, assetRuntimeLabel(item), readinessEngineVersion(current),
        readinessStates[item.firstReport?.status] || '—', currentStatus, details, evidence];
    });
    results.replaceChildren(importTable(['资产', '类型', '采样版本', '首采结果', '最近结果', '体检项', '原始证据与操作'], rows));
  }
  async function listBatches(append = false) {
    const owner = csrf;
    const response = await api(`${batchRoot}?after=${encodeURIComponent(append ? nextBatch : '')}`);
    if (owner !== csrf) return;
    if (!append) batches.replaceChildren(new Option('选择批次', ''));
    for (const item of response.batches) {
      if (![...batches.options].some(option => option.value === item.id)) {
        batches.add(new Option(`${formatTime(item.createdAt)} · ${item.assetCount} 项 · ${item.id.slice(0, 8)}`, item.id));
      }
    }
    nextBatch = response.next;
    more.hidden = !nextBatch;
    if (batch) selectBatch(batch);
  }
  function selectBatch(selected) {
    if (![...batches.options].some(option => option.value === selected.id)) {
      batches.add(new Option(`${formatTime(selected.createdAt)} · ${selected.items.length} 项 · ${selected.id.slice(0, 8)}`, selected.id));
    }
    batches.value = selected.id;
  }
  async function openBatch(id) {
    const request = ++batchRequest;
    const owner = csrf;
    loadingBatch = true;
    renderBatch();
    try {
      const selected = await api(`${batchRoot}/${id}`);
      if (owner !== csrf || request !== batchRequest) return;
      if (batch?.id !== selected.id) supportEvent.value = '';
      batch = selected;
      if (document.body.dataset.activeView === 'assets') {
        history.replaceState(history.state, '', `#assets?batch=${id}`);
      }
      selectBatch(batch);
      progress.textContent = '';
    } catch (error) {
      if (owner === csrf && request === batchRequest) {
        if (batch) selectBatch(batch);
        else batches.value = '';
        throw error;
      }
    } finally {
      if (owner === csrf && request === batchRequest) {
        loadingBatch = false;
        renderBatch();
      }
    }
  }
  async function checkBatch(filter) {
    if (!batch || checking || applying || loadingBatch) return;
    const id = batch.id, owner = csrf, ids = batch.items.filter(filter).map(item => item.assetId);
    checking = true;
    renderBatch();
    try {
      for (let offset = 0; offset < ids.length; offset += 5) {
        if (owner !== csrf) return;
        const chunk = ids.slice(offset, offset + 5);
        progress.textContent = `正在验收 ${offset + 1}–${offset + chunk.length} / ${ids.length}`;
        const updated = await api(`${batchRoot}/${id}/check`, 'POST', {ids: chunk});
        if (owner !== csrf) return;
        batch = updated;
        renderBatch();
      }
      progress.textContent = `本次检查 ${ids.length} 项 · ${batch.items.filter(needsRecheck).length} 项待复检`;
      await refresh();
    } catch (error) { if (owner === csrf) progress.textContent = error.message; }
    finally { checking = false; renderBatch(); }
  }
  const showError = error => { progress.textContent = error.message; };
  panel.addEventListener('toggle', () => {
    if (panel.open && nativeOverview && currentRole === 'admin' && !currentOrganization) void listBatches().catch(showError);
  });
  panel.addEventListener('onboarding-route', ({detail: id}) => {
    if (!sampleUUID.test(id || '')) return;
    panel.open = true;
    if (batch?.id !== id && !checking) void openBatch(id).catch(showError);
  });
  panel.addEventListener('onboarding-reset', () => {
    batchRequest++;
    plan = batch = null;
    supportEvent.value = '';
    loadingBatch = false;
    form.reset(); apply.disabled = true; output.replaceChildren(); status.textContent = ''; progress.textContent = '';
    batches.replaceChildren(new Option('选择批次', '')); nextBatch = ''; more.hidden = true;
    renderBatch();
  });
  batches.addEventListener('change', () => {
    if (batches.value) void openBatch(batches.value).catch(showError);
    else { batch = null; batchRequest++; loadingBatch = false; progress.textContent = ''; history.replaceState(history.state, '', '#assets'); renderBatch(); }
  });
  more.addEventListener('click', () => void listBatches(true).catch(showError));
  probe.addEventListener('click', () => void checkBatch(pending));
  recheck.addEventListener('click', () => void checkBatch(needsRecheck));
  download.addEventListener('click', async () => {
    download.disabled = true;
    try {
      const result = await api(`/api/assets/import/export?after=${encodeURIComponent(nextExport)}`);
      const url = URL.createObjectURL(new Blob([JSON.stringify({ assets: result.assets }, null, 2)], {type:'application/yaml'}));
      const link = document.createElement('a'); link.href = url; link.download = `dbsphere-assets-${exportPage}.yaml`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      nextExport = result.next; exportPage = nextExport ? exportPage + 1 : 1;
      download.textContent = nextExport ? '导出下一批 YAML' : '导出 YAML';
      status.textContent = `已导出 ${result.assets.length} 项及凭据引用`;
    } catch (error) { status.textContent = error.message; }
    finally { download.disabled = false; }
  });
}

setupAssetImport();

function databaseRuntimeGroup(runtime) { return isMySQLFamily(runtime) || ['dm8','kingbase','opengauss','redis','etcd','sqlserver','oracle','oceanbase','tidb', 'mongodb', 'clickhouse', 'doris', 'gbase'].includes(runtime) ? runtime : 'postgres'; }

function editAsset(asset) {
  editingAsset = asset.id;
  const form = $('asset-form');
  for (const option of $('runtime').options) option.disabled = databaseRuntimeGroup(option.value) !== databaseRuntimeGroup(asset.runtime);
  for (const [field, value] of Object.entries({
    name: asset.name, host: asset.host, port: asset.port, database: asset.database,
    username: asset.username, sslMode: asset.sslMode, runtime: asset.runtime,
    linuxHost: asset.linuxHost, linuxExporterPort: asset.linuxExporterPort, k8sCluster: asset.k8sCluster, namespace: asset.namespace,
    workload: asset.workload, pod: asset.pod, node: asset.node,
    poolerEndpoint: asset.poolerEndpoint, clusterName: asset.clusterName, environment: asset.environment,
    tags: asset.tags?.join(', ')
  })) form.elements[field].value = value ?? '';
  form.elements.password.value = '';
  form.elements.poolerUrl.value = '';
  form.elements.poolerClear.checked = false;
  form.elements.patroniUrl.value = '';
  form.elements.patroniClear.checked = false;
  $('runtime').dispatchEvent(new Event('change'));
  $('asset-submit').textContent = '更新资产';
  $('asset-dialog').dataset.mode = 'edit';
  $('asset-dialog-title').textContent = asset.runtime === 'dm8' ? '编辑达梦 DM8 实例' :
    isMySQLFamily(asset.runtime) ? `编辑 ${mysqlFamilyNames[asset.runtime]} 实例` : asset.runtime === 'kingbase' ? '编辑金仓 V9 实例' :
    asset.runtime === 'opengauss' ? '编辑 openGauss 实例' : asset.runtime === 'redis' ? '编辑 Redis 实例' : asset.runtime === 'etcd' ? '编辑 etcd 成员' : '编辑 PostgreSQL 实例';
  $('asset-error').textContent = '';
  if (!$('asset-dialog').open) $('asset-dialog').showModal();
}

function resetEdit() {
  if ($('asset-dialog').open) $('asset-dialog').close();
  editingAsset = null;
  $('asset-dialog-title').textContent = '纳管数据库实例';
  $('asset-error').textContent = '';
  for (const option of $('runtime').options) option.disabled = false;
  $('asset-form').reset();
  $('asset-organization-field').hidden = true;
  $('asset-organization-field').querySelector('select').disabled = true;
  $('runtime').dispatchEvent(new Event('change'));
  $('asset-submit').textContent = '保存资产';
  $('asset-dialog').dataset.mode = 'new';
  $('asset-integrations').open = false;
}

const replayLayers = { app: '应用 Trace', entry: '入口探测', storage: '容器与存储', postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', greatsql: 'GreatSQL', sqlserver: 'SQL Server', oracle: 'Oracle', oceanbase: 'OceanBase', tidb: 'TiDB', mongodb: 'MongoDB', clickhouse: 'ClickHouse', doris: 'Apache Doris', gbase: 'GBase 8a', dm8: '达梦 DM8', kingbase: '金仓 V9', opengauss: 'openGauss', redis: 'Redis', etcd: 'etcd', sql: 'SQL', linux: 'Linux', k8s: 'Kubernetes', replication: '复制与高可用', notification: '通知投递',
  pooler: 'PgBouncer', response: '处置', ai: 'AI 辅助' };
const replayStrength = { direct: '直接证据', correlated: '时间相关', conflict: '标识不符', insufficient: '证据不足', record: '事件记录' };
const replayKinds = { trace_span: '应用 Span', event_started: '事件开始', event_ended: '事件关闭', alert_firing: '告警触发', alert_recovered: '告警恢复',
  ai_evidence_review: '模型证据审核',
  risk_forecast: '无模型风险预警', risk_forecast_cleared: '风险信号回落',
  routing_observed: '入口诊断更新',
  postgres_ha_read_entry: 'PostgreSQL 备库入口异常',
  alert_recovery_pending: '开始观察恢复', alert_recovery_cancelled: '异常再次出现',
  notification_delivery: '通知尝试', notification_retry: '通知重试',
  external_alert_firing: '外部告警触发', external_alert_resolved: '外部告警恢复', external_ticket_linked: '外部工单关联',
  external_ticket_receipt: '外部工单回执',
  collection_error: '采集发现异常', collection_recovered: '采样已恢复', mysql_lock_wait: 'InnoDB 锁等待', sqlserver_lock_wait: 'SQL Server 事务锁阻塞', oracle_lock_wait: 'Oracle 事务锁阻塞', oracle_tablespace_capacity: 'Oracle 表空间使用率过高', oceanbase_request_latency: 'OceanBase 租户请求延迟', tidb_transaction_wait: 'TiDB 事务等待', mongodb_primary_election: 'MongoDB 主节点不可见或切换', mongodb_replica_lag: 'MongoDB 副本应用落后', clickhouse_replica_backlog: 'ClickHouse 副本积压或失联', clickhouse_disk_capacity: 'ClickHouse 磁盘使用率升高', rds_cloudwatch_gap: 'AWS RDS CloudWatch 采样缺口', dm8_lock_wait: '达梦事务锁等待', kingbase_lock_wait: '金仓锁等待', opengauss_lock_wait: 'openGauss 锁等待', recovery_verified: '人工验证恢复',
  redis_eviction: 'Redis 缓存淘汰', redis_sentinel_failover: 'Sentinel 主节点异常或切换', redis_slots_unhealthy: 'Redis 槽位异常',
  etcd_leader_change: 'etcd Leader 中断或切换', etcd_health_degraded: 'etcd 健康检查异常', etcd_disk_latency: 'etcd 磁盘延迟',
  linux_state: 'Linux 采集', k8s_state: 'Kubernetes 采集', pgbouncer_state: 'PgBouncer 采集', patroni_state: 'Patroni 采集',
  event_acknowledged: '事件确认', event_handoff: '值班交接', operator_response: '处置记录', rca_decision: '人工复核', ai_advisory: 'AI 分析建议' };

function statementComparisonPanel(event) {
  const panel = cell('details', '', 'settings-details');
  panel.id = 'event-statement-comparison';
  panel.append(cell('summary', 'SQL 性能对比与复测'));
  const output = cell('div', '', 'list');
  panel.append(output);
  const path = `/api/events/${event.id}/statement-comparison`;
  const labels = {ok: '可比较', partial: '部分覆盖', missing: '缺采', low_calls: '调用数不足', reset: '统计重置或实例变化', truncated: '超出采样上限'};
  const numberFormat = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 3});
  const formatNumber = value => numberFormat.format(value);
  const duration = value => value == null ? '—' : `${formatNumber(value)} ms`;
  function sampleLink(asset, sample, label) {
    const link = cell('a', label, 'monitor-link');
    link.href = '#sample?' + new URLSearchParams({asset, sample, return: 'incidents?' + investigationParams(event.id)});
    return link;
  }
  function render(result) {
    const report = cell('article', '', 'response-form');
    if (result.evidenceId) report.dataset.retest = result.evidenceId;
    report.append(cell('p', `${result.source} · ${result.fingerprint}`));
    const ratio = result.ratio != null ? `平均耗时为基准的 ${formatNumber(result.ratio)} 倍` :
      result.status === 'identity_changed' ? '两个窗口统计身份不同，无法比较' : '证据不足，无法比较平均耗时';
    report.append(cell('p', ratio, 'hint'));
    report.append(importTable(['窗口', '覆盖', '区间数', '缺采／重置', '调用数', '总耗时', '平均耗时', '原始采样'],
      [['基准期', result.baseline], ['对比期', result.current]].map(([label, window]) => {
        const links = cell('div', '', 'actions');
        if (window.firstSampleId) links.append(sampleLink(result.assetId, window.firstSampleId, `${label}首条原始采样`));
        if (window.lastSampleId) links.append(sampleLink(result.assetId, window.lastSampleId, `${label}末条原始采样`));
        return [label, `${labels[window.status]} · ${window.samples} 样本 · ${formatNumber(window.coveredSeconds)} 秒`,
          window.pairs, `${window.missingPairs}／${window.resetPairs}`, window.calls, duration(window.totalMs), duration(window.averageMs), links];
      })));
    if (result.slowLogs) {
      const logScope = {
        operator: '慢日志分布按操作人确认的日志指纹统计。已核对组织、资产和数据库。请人工核对该指纹与 Performance Schema Digest 的对应关系。',
        unmapped: '慢日志缺采。可从日志分析复制已关联资产的 MySQL 慢日志记录 ID。',
        query_id: '慢日志分布来自同库、同 Query ID 的已导入记录。角色与顶层属性须另行核对。'
      };
      report.append(cell('p', logScope[result.slowLogs.identity || 'query_id']));
      report.append(importTable(['窗口', '日志数', '中位耗时', 'P95', '证据'],
        [['基准期', result.slowLogs.baseline], ['对比期', result.slowLogs.current]].map(([label, logs]) => {
          const link = cell('a', logs.batchId ? '查看慢日志原始记录' : '脱敏慢日志', 'monitor-link');
          if (logs.batchId) {
            link.href = '#logs?' + new URLSearchParams({batch: logs.batchId, source: logs.lastLogId, incident: event.id});
          } else {
            link.href = `/api/assets/${result.assetId}/slow-logs/${logs.lastLogId}`;
            link.target = '_blank'; link.rel = 'noopener';
          }
          const count = logs.status === 'missing' ? '缺采' : logs.status === 'truncated' ? '超过 1000' : logs.count;
          return [label, count, duration(logs.medianMs), duration(logs.p95Ms),
            logs.lastLogId && currentRole === 'admin' ? link : '—'];
        })));
    }
    if (result.plan) {
      const plan = cell('details', '', 'settings-details');
      plan.append(cell('summary', '查看脱敏执行计划'), cell('p',
        `${result.plan.changed ? '节点结构有变化' : '节点结构一致'} · ${result.plan.identity === 'explain' ? '已核对 PostgreSQL Query ID' : '指纹由操作人确认'}`));
      const before = new Map(result.plan.baseline.map(node => [node.path, node]));
      const after = new Map(result.plan.current.map(node => [node.path, node]));
      plan.append(importTable(['节点路径', '基准节点', '基准估算行数', '对比节点', '对比估算行数'],
        [...new Set([...before.keys(), ...after.keys()])].map(key => [key, before.get(key)?.operation ?? '—',
          before.get(key)?.estimatedRows ?? '—', after.get(key)?.operation ?? '—', after.get(key)?.estimatedRows ?? '—'])));
      report.append(plan);
    }
    if (result.hasText && result.evidenceId && currentRole === 'admin') {
      const original = cell('details', '', 'settings-details');
      original.append(cell('summary', '读取已保留的 SQL 原文'));
      const contents = cell('div');
      original.append(contents);
      let request = 0;
      original.addEventListener('toggle', async () => {
        const id = ++request;
        contents.replaceChildren();
        if (!original.open) return;
        contents.append(cell('p', '正在读取 SQL 原文…', 'hint'));
        try {
          const data = await api(`${path}/${result.evidenceId}/text`, 'POST');
          if (id !== request || !original.open) return;
          contents.replaceChildren(cell('p', `可读取至 ${formatTime(data.expiresAt)}`), cell('pre', data.text));
        } catch (error) {
          if (id === request) contents.replaceChildren(cell('p', error.message, 'warning'));
        }
      });
      report.append(original);
    }
    return report;
  }
  let loaded = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loaded) return;
    loaded = true;
    try {
      const data = await api(path);
      const history = cell('div', '', 'list');
      for (const result of data.retests || []) history.append(render(result));
      output.replaceChildren(history);
      if (panel.dataset.retestTarget) history.querySelector(`[data-retest="${panel.dataset.retestTarget}"]`)?.scrollIntoView({block:'nearest'});
      if (!['admin', 'operator'].includes(currentRole)) return;
      const form = cell('form', '', 'response-form');
      const status = cell('p', '', 'hint');
      status.setAttribute('role', 'status');
      const field = (name, title, tag = 'input') => {
        const label = cell('label', title);
        const input = cell(tag);
        input.name = name;
        label.append(input); form.append(label);
        return input;
      };
      const fingerprint = field('fingerprint', data.engine === 'mysql' ? 'MySQL Digest' : 'PostgreSQL SQL 指纹');
      fingerprint.required = true; fingerprint.maxLength = 64;
      const eventTime = new Date(data.startedAt);
      const dateFields = [['baselineFrom', '基准开始', -30], ['baselineTo', '基准结束', 0],
        ['currentFrom', '对比开始', 0], ['currentTo', '对比结束', 30]];
      for (const [name, label, minutes] of dateFields) {
        const input = field(name, label + '（本地时间）');
        input.type = 'datetime-local'; input.step = '0.001'; input.required = true;
        const value = new Date(Math.min(Date.now(), eventTime.getTime() + minutes * 60000));
        input.value = new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 23);
      }
      const slowLog = data.engine === 'mysql' ? field('slowLogId', '已核对的慢日志记录 ID（可选）') : null;
      if (slowLog) slowLog.maxLength = 36;
      for (const [name, title] of [['baselinePlan','基准计划 JSON（可选）'],['currentPlan','对比计划 JSON（可选）']]) {
        const input = field(name,title,'textarea');
        input.maxLength = 50000; input.rows = 3;
      }
      let sqlText;
      if (currentRole === 'admin') {
        const policy = await api('/api/admin/statement-text-retention?' + new URLSearchParams({organizationId:data.organizationId})).catch(() => null);
        if (policy?.days > 0) {
          sqlText = field('sqlText', `附加 SQL 原文（可选，加密保留 ${policy.days} 天）`, 'textarea');
          sqlText.maxLength = 8192; sqlText.rows = 3;
        }
      }
      const actions = cell('div', '', 'actions');
      const preview = cell('button', '比较两个窗口'); preview.type = 'submit';
      const save = cell('button', '保存到原事件', 'ghost'); save.type = 'submit'; save.value = 'save';
      actions.append(preview, save);
      form.append(actions, status);
      output.prepend(form);
      form.addEventListener('submit', async evt => {
        evt.preventDefault();
        preview.disabled = save.disabled = true;
        status.textContent = '正在读取监控库采样…';
        try {
          const formData = new FormData(form);
          const iso = name => new Date(formData.get(name)).toISOString();
          const input = {fingerprint: fingerprint.value.trim().toLowerCase(),
            baseline: {from: iso('baselineFrom'), to: iso('baselineTo')}, current: {from: iso('currentFrom'), to: iso('currentTo')},
            save: evt.submitter?.value === 'save'};
          if (slowLog?.value.trim()) input.slowLogId = slowLog.value.trim().toLowerCase();
          if (input.save && sqlText?.value.trim()) input.sqlText = sqlText.value;
          for (const name of ['baselinePlan', 'currentPlan']) {
            const text = formData.get(name).trim();
            // JSON.parse would round the signed 64-bit PostgreSQL Query Identifier.
            if (text) input[`${name}Json`] = text;
          }
          const result = await api(path, 'POST', input);
          history.querySelector('[data-comparison-preview]')?.remove();
          const card = render(result);
          if (!result.evidenceId) card.dataset.comparisonPreview = 'true';
          history.prepend(card);
          if (result.evidenceId && sqlText) sqlText.value = '';
          status.textContent = result.evidenceId ? '已保存到原事件。刷新后可在证据助手中引用。' : '已计算对比结果';
        } catch (error) { status.textContent = error.message; }
        finally { preview.disabled = save.disabled = false; }
      });
    } catch (error) { output.replaceChildren(cell('p', error.message, 'warning')); loaded = false; }
  });
  return panel;
}

function evidenceReviewPanel(event, showSource) {
  const panel = cell('details', '', 'settings-details ai-evidence-panel');
  panel.append(cell('summary', '证据助手'));
  const output = cell('div', '', 'list');
  panel.append(output);
  const path = '/api/events/' + event.id + '/ai-evidence-review';
  const kinds = {candidate: '候选解释', counterevidence: '反证', verification: '核查建议'};
  const status = {
    no_model: '规则核查 · 模型未接入', ready: '规则核查 · 可请求模型审核', model: '模型审核已记录',
    model_saved: '上次模型审核', model_unavailable: '模型暂不可用 · 显示规则核查',
    invalid_citations: '模型引用无法验证 · 显示规则核查', insufficient: '证据不足',
    budget_exhausted: '当日模型预算已用完 · 显示规则核查',
    license_unavailable: '企业 AI 授权不可用 · 显示规则核查',
    question_disabled: '组织未允许发送核查问题 · 显示规则核查',
    queue_full: '审核队列已满 · 显示规则核查',
    queue_timeout: '等待审核超时 · 显示规则核查',
    policy_changed: '模型策略已更新 · 显示规则核查'
  };
  let loaded = false;
  let topic = 'event';
  const load = async (input, message = '') => {
    loaded = true;
    try {
      const review = await api(path + '?topic=' + topic, input ? 'POST' : 'GET', input);
      output.replaceChildren(cell('p', message || status[review.status] || review.status, 'hint'),
        cell('small', '事件证据 ' + review.sources.length + ' 项 · ' + review.inputBytes + '/' + review.maxInputBytes +
          ' 字节 · 每日模型请求上限 ' + review.dailyLimit, 'hint'));
      if (review.enterprise) {
        const topics = document.createElement('select');
        for (const [value,label] of enterpriseAITopics) topics.add(new Option(label,value,false,topic === value));
        const label = cell('label', '审核专题 ');
        label.append(topics);
        topics.addEventListener('change', () => { topic = topics.value; void load(); });
        output.append(label);
      }
      const sources = new Map(review.sources.map(source => [source.id,source]));
      for (const claim of review.result.claims) {
        const row = cell('article', '', 'evidence');
        row.append(cell('strong', kinds[claim.kind] + (claim.origin === 'rule' ? ' · 规则补充' : '')), cell('p', claim.text));
        const actions = cell('div', '', 'actions');
        for (const id of claim.evidenceIds) {
          const source = sources.get(id);
          if (!source) continue;
          const link = cell('button', '证据 ' + id.slice(0,8), 'monitor-link');
          link.type = 'button';
          link.title = id + ' · ' + formatTime(source.observedAt);
          link.addEventListener('click', () => showSource(id));
          actions.append(link);
          if (source.sampleId) actions.append(replaySampleLink(event.assetId,source.sampleId));
        }
        row.append(actions);
        output.append(row);
      }
      if (review.result.uncertainty) output.append(cell('p', review.result.uncertainty, 'hint'));
      if (review.result.promptVersion) output.append(cell('small', '提示词版本 ' + review.result.promptVersion, 'hint'));
      if (review.canRequest && review.status !== 'budget_exhausted') {
        const preview = cell('details', '', 'settings-details');
        preview.append(cell('summary', '预览送审证据 · ' + review.endpointModel),
          cell('pre', JSON.stringify({sources:review.sendSources || review.sources,runbooks:review.runbooks || []}, null, 2), 'ai-evidence-preview'));
        const form = cell('form', '', 'ai-evidence-request');
        const question = Object.assign(document.createElement('textarea'), {maxLength: 400, rows: 2,
          value: review.canSendQuestion === false ? '' : input?.question || ''});
        if (review.canSendQuestion !== false) accessField(form, '核查问题（可选）', question);
        const analyze = cell('button', '请求模型审核', 'ghost small-button');
        analyze.type = 'submit';
        form.addEventListener('submit', event => {
          event.preventDefault();
          const text = question.value;
          analyze.disabled = true;
          question.disabled = true;
          analyze.textContent = '审核中';
          void load({preview: review.preview, question: text});
        });
        form.append(analyze);
        output.append(preview, form);
      }
    } catch (error) {
      if (error.status === 409 && input) return load(undefined, error.message);
      const retry = cell('button', '重新读取证据', 'ghost small-button');
      retry.type = 'button';
      retry.addEventListener('click', () => void load());
      output.replaceChildren(cell('p', error.message, 'warning'), retry);
    }
  };
  panel.addEventListener('toggle', () => { if (panel.open && !loaded) void load(); });
  return panel;
}

function replaySampleLink(assetId, sampleId) {
  const link = cell('a', '原始采样', 'monitor-link');
  link.href = `/api/assets/${assetId}/samples/${sampleId}`;
  link.target = '_blank'; link.rel = 'noopener';
  return link;
}

function investigationParams(eventId) {
  const params = new URLSearchParams(location.hash.startsWith('#incidents?') ? location.hash.split('?')[1] : '');
  return params.get('event') === eventId ? params : new URLSearchParams({event: eventId});
}

function eventMonitoringReturn(value) {
  if (typeof value !== 'string' || value.length > 4000 || !/^(overview|monitoring|live|storage|wallboard|logs|engine-diagnosis|ha-history|service-reports)(?:\?|$)/.test(value)) return '';
  const [view, query] = value.split('?', 2);
  const params = new URLSearchParams(query);
  params.delete('incidentReturn');
  if (params.get('return')?.startsWith('incidents?')) params.delete('return');
  return params.size ? `${view}?${params}` : view;
}

function eventMonitoringRange(eventId) {
  const source = eventMonitoringReturn(investigationParams(eventId).get('return'));
  const params = new URLSearchParams(source.split('?')[1]);
  const from = Date.parse(params.get('from')), to = Date.parse(params.get('to') || params.get('end'));
  return Number.isFinite(from) && Number.isFinite(to) && to - from >= 60000 ? { from, to } : null;
}

async function openEventMonitoring(event, topic, point) {
  try {
    if (!workspaceData.loaded) await prepareWorkspace();
    if (selectedEvent !== event.id) return;
    const current = `incidents?${investigationParams(event.id)}`;
    const scope = eventMonitoringRange(event.id);
    monitoring.openIncident(event, topic, { ...scope, ...point, return: current });
    setView('monitoring');
  } catch (error) { notice(error.message, true); }
}

function openEventStorage(event, range) {
  const anchor = eventMonitoringRange(event.id);
  const to = Math.min(Date.now(), range?.to || anchor?.to || (Date.parse(event.endedAt) || Date.now()) + 900000);
  const from = range?.from || anchor?.from || Math.max(to - 7 * 86400000, Date.parse(event.startedAt) - 900000);
  const query = new URLSearchParams({ mode: 'history', topic: 'containers', asset: event.assetId, event: event.id,
    from: new Date(Math.min(from, to - 60000)).toISOString(), to: new Date(to).toISOString(), return: `incidents?${investigationParams(event.id)}` });
  setView('storage?' + query);
}

const investigationMetrics = {
  'pg.blocked_sessions': ['阻塞会话', ''],
  'pgbouncer.waiting_clients': ['PgBouncer 等待客户端', ''],
  'pg.replication_lag_bytes': ['主库记录的最大回放差距', ' B'],
  'k8s.pvc_used_percent': ['同一 PVC 已用容量', '%'],
  'container.io_pressure': ['同一容器 I/O PSI avg10', '%']
};

function incidentPointKey(point) {
  return point.evidenceId || (point.traceId && point.spanId ? `${point.traceId}:${point.spanId}` : '');
}

function incidentPointSource(event, point, title) {
  if (point.sampleId) {
    const link = replaySampleLink(event.assetId, point.sampleId);
    if (title) link.textContent = title;
    return link;
  }
  if (!point.traceId) return null;
  const link = cell('a', title || '原始 Trace', 'monitor-link');
  link.href = `/api/assets/${event.assetId}/traces/${point.traceId}`;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

function investigationPanel(event, replay, analysis, scope, grafanaLink, impact) {
  const panel = cell('section', '', 'investigation');
  panel.setAttribute('aria-label', '事件调查工作台');
  const grid = cell('div', '', 'investigation-grid');
  const timeline = cell('section', '', 'investigation-pane');
  const diagnosis = cell('section', '', 'investigation-pane');
  grid.append(timeline, diagnosis);
  panel.append(grid);
  const phases = [['before', '故障前'], ['during', '触发时'], ['peak', '峰值'], ['after', '恢复后']];
  const layers = [['all', '全部'], ['app', '应用'], ['pooler', '入口与连接池'], ['postgres', '数据库'], ['infra', 'Linux / Kubernetes'], ['storage', '容器 / 磁盘 / PVC']];
  const layerKeys = {app: ['app'], pooler: ['entry', 'pooler'], postgres: ['postgres', 'mysql', 'mariadb', 'greatsql', 'sqlserver', 'oracle', 'oceanbase', 'tidb', 'mongodb', 'clickhouse', 'doris', 'gbase', 'dm8', 'kingbase', 'opengauss', 'redis', 'sql', 'replication'], infra: ['linux', 'k8s', 'etcd'], storage: ['storage']};
  const comparisons = new Map((replay.comparison || []).map(row => [row.phase, row]));
  if (replay.peak) comparisons.set('peak', replay.peak);
  const graph = analysis.graph || { nodes: [], edges: [] };
  const graphNodes = new Map(graph.nodes.map(node => [node.id, node]));
  const orderedPoints = replay.points.filter(point => incidentPointKey(point) && Number.isFinite(Date.parse(point.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const eventStart = Date.parse(event.startedAt);
  const firstEvidence = Date.parse(orderedPoints[0]?.at) || eventStart;
  const lastEvidence = Date.parse(orderedPoints.at(-1)?.at) || eventStart;
  const trackWindow = { from: Math.min(eventStart, firstEvidence) - 60000,
    to: Math.max(Date.parse(event.endedAt) || eventStart, lastEvidence) + 60000 };
  const services = [...new Set(orderedPoints.filter(point => point.layer === 'app' && point.source).map(point => point.source))].sort();
  const coverage = Object.keys(replay.observedLayers || {}).filter(key => replay.observedLayers[key])
    .map(key => replayLayers[key]).filter(Boolean);
  const summary = cell('div', '', 'investigation-overview');
  const affected = new Set(impact?.members?.map(row => row.assetId) || []);
  affected.add(event.assetId);
  summary.append(cell('p', `首次触发 ${formatTime(event.startedAt)}`),
    cell('p', `涉及 ${affected.size} 个实例 · ${coverage.length} 个有证据的层级 · ${orderedPoints.length} 条证据`),
    cell('small', coverage.join(' / ')));
  summary.append(makeControl('核对同窗跨层身份', () => openEventStorage(event, trackWindow)));
  panel.prepend(summary);
  const params = investigationParams(event.id);
  let phase = phases.some(([key]) => key === params.get('focusPhase')) ? params.get('focusPhase') : 'during';
  let layer = layers.some(([key]) => key === params.get('focusLayer')) ? params.get('focusLayer') : 'all';
  let service = services.includes(params.get('focusService')) ? params.get('focusService') : '';
  let focused = orderedPoints.find(point => incidentPointKey(point) === params.get('focusPoint'));
  let playTimer = null;
  const anchor = cell('p', '', 'investigation-anchor');
  const list = cell('div', '', 'investigation-signals');
  const lanes = cell('div', '', 'investigation-lanes');
  const selection = cell('div', '', 'investigation-selection');
  const selectedRelations = cell('div', '', 'investigation-relations');
  const compare = cell('section', '', 'investigation-differences');
  const player = cell('div', '', 'investigation-player');
  player.setAttribute('aria-label', '事件回放控制');
  const playButton = makeControl('播放', togglePlayback);
  playButton.setAttribute('aria-label', '播放事件回放');
  playButton.setAttribute('aria-pressed', 'false');
  const previousFrame = makeControl('上一条', () => { stopPlayback(); step(-1); });
  const nextFrame = makeControl('下一条', () => { stopPlayback(); step(1); });
  const scrubber = cell('input');
  scrubber.type = 'range'; scrubber.min = '0'; scrubber.step = '1';
  scrubber.setAttribute('aria-label', '证据时间轴游标');
  scrubber.addEventListener('input', () => { stopPlayback(); activateFrame(Number(scrubber.value)); });
  const timeReadout = cell('small', '', 'investigation-playback-readout');
  const controls = cell('div', '', 'investigation-player-controls');
  controls.append(previousFrame, playButton, nextFrame, timeReadout);
  if (services.length) {
    const selector = cell('select');
    selector.setAttribute('aria-label', '应用服务');
    for (const name of ['', ...services]) selector.append(new Option(name || '全部应用服务', name));
    selector.value = service;
    selector.addEventListener('change', () => {
      stopPlayback(); service = selector.value;
      if (focused && !inService(focused)) focused = undefined;
      render(true);
    });
    controls.append(selector);
  }
  player.append(controls, scrubber);
  const phaseBar = cell('div', '', 'investigation-stages');
  phaseBar.setAttribute('aria-label', '故障阶段');
  lanes.setAttribute('aria-label', '同窗分层证据');
  const phaseControls = phases.map(([key, label]) => {
    const button = cell('button', '', 'investigation-stage');
    button.type = 'button';
    const stage = stagePoint(key);
    const at = stage?.sampleAt || stage?.at;
    button.append(cell('strong', label), cell('small', at ? formatTime(at) : key === 'after' && event.status === 'open' ? '待恢复' : '缺采样'));
    button.addEventListener('click', () => { stopPlayback(); phase = key; focused = undefined; render(true); });
    button.dataset.phase = key;
    phaseBar.append(button);
    return button;
  });
  timeline.append(cell('h4', '事件证据回放'), phaseBar, player, anchor, lanes, selection, selectedRelations, compare, list);
  const exportButton = cell('button', '下载当前证据复盘', 'ghost small-button');
  exportButton.type = 'button';
  const rank = candidate => Number(candidate.review?.status !== 'rejected') * 4 + Number(candidate.evidenceStrength === 'direct');
  const candidates = (analysis.candidates || []).slice().sort((a, b) => rank(b) - rank(a));
  const primary = candidates[0];
  const supportNodes = new Set((primary?.supports || []).map(id => id.includes(':') ? id : `evidence:${id}`));
  const supportingPoint = replay.points.find(point => point.sampleId && point.strength === 'direct' &&
    supportNodes.has(`sample:${point.sampleId}`) && supportNodes.has(`evidence:${point.evidenceId}`));
  const sampleOnly = (analysis.graph?.nodes || []).find(node => node.type === 'sample' && supportNodes.has(node.id));
  const explainsLock = scope?.locks && (!primary || supportNodes.has(`sample:${scope.locks.sampleId}`));
  const strongestSource = (explainsLock ? scope.locks : null) || supportingPoint ||
    (sampleOnly ? {sampleId: sampleOnly.id.slice(7), at: sampleOnly.at} : null);
  diagnosis.append(cell('h4', '根因与关键证据'));
  if (primary) {
    diagnosis.append(cell('div', replayStrength[primary.evidenceStrength] || '待核验', `investigation-confidence is-${primary.evidenceStrength}`),
      cell('strong', primary.hypothesis || primary.title, 'investigation-hypothesis'));
  } else diagnosis.append(cell('p', '当前还缺少可核验的根因候选。', 'hint'));
  if (strongestSource) {
    const title = explainsLock ? '查看阻塞者原始采样' : primary?.evidenceStrength === 'direct' ? '查看关键原始采样' : '核对候选原始采样';
    const link = incidentPointSource(event, strongestSource, title);
    link.classList.add('investigation-primary');
    diagnosis.append(link);
    const at = strongestSource.sampleAt || strongestSource.at;
    if (at) diagnosis.append(cell('small', formatTime(at)));
  } else if (replay.detection?.sampleId) {
    diagnosis.append(incidentPointSource(event, replay.detection, '查看触发原始采样'));
  }
  if (scope?.locks) {
    const locks = scope.locks;
    if (!explainsLock) diagnosis.append(incidentPointSource(event, locks, '触发锁链采样'));
    const pairs = cell('ul', '', 'investigation-locks');
    for (const pair of locks.pairs) {
      const line = cell('li', `等待 PID ${pair.waitingPid} → 阻塞 PID ${pair.blockerPid}`);
      const ids = [pair.waitingQueryId && `等待 SQL ${pair.waitingQueryId}`, pair.blockerQueryId && `阻塞 SQL ${pair.blockerQueryId}`].filter(Boolean);
      line.append(cell('small', ids.join(' · ') || '当前样本未提供会话 Query ID'));
      pairs.append(line);
    }
    diagnosis.append(pairs);
    const sampleLabels = { previous: '前一采样', next: '后一采样' };
    const sampleStatus = { missing: '缺少可比锁链', unverified_instance: '实例身份未核对', instance_changed: '实例身份或启动时刻变化' };
    const pairStatus = { same_sessions: '同一对会话再次出现', pid_reused: 'PID 对应的会话已变化',
      unknown_identity: '缺少会话启动时间', not_observed: '未观测到这对 PID' };
    if (locks.adjacent?.length) {
      diagnosis.append(cell('h5', '相邻锁链采样'));
      for (const sample of locks.adjacent) {
        const entry = cell('p', `${sampleLabels[sample.position]} · ${formatTime(sample.at)} · `);
        if (sample.sampleId) entry.append(incidentPointSource(event, sample, '查看相邻原始采样'), ' · ');
        entry.append(sampleStatus[sample.status] || sample.pairs.map(pair =>
          `${pair.waitingPid} → ${pair.blockerPid} ${pairStatus[pair.status]}`).join('；'));
        diagnosis.append(entry);
      }
    }
  }
  const conflicts = replay.points.filter(point => point.strength === 'conflict');
  const reasons = [...(primary?.missing || []), primary?.limitation].filter(Boolean);
  const cautions = cell('div', '', 'investigation-cautions');
  if (primary?.review?.status) cautions.append(cell('p', primary.review.status === 'rejected' ? '人工复核已驳回' : '已记录人工复核'));
  if (primary?.against?.length || conflicts.length) {
    const counterEvidence = primary?.against?.[0];
    cautions.append(cell('strong', '反证与标识冲突'),
      cell('p', conflicts[0]?.limitation || (typeof counterEvidence === 'string' ? counterEvidence : '详见根因候选中的反证。')));
  }
  if (primary) {
    const sources = cell('div', '', 'investigation-candidate-sources');
    for (const [key, title] of [['supports', '支持证据'], ['against', '反证']]) {
      const ids = primary[key] || [];
      const rows = ids.slice(0, 6).map(id => {
        const node = graphNodes.get(id) || graphNodes.get(`evidence:${id}`);
        const point = orderedPoints.find(item => evidenceNodes(item).includes(node?.id || id));
        if (point) return makeControl(node?.label || replayKinds[point.kind] || point.kind, () => selectPoint(point, 'all'));
        if (node?.source) {
          const link = cell('a', node.label || id, 'monitor-link');
          link.href = node.source;
          return link;
        }
        return cell('span', node?.label || id);
      });
      if (rows.length) sources.append(cell('strong', title), ...rows);
    }
    if (sources.childElementCount) cautions.append(sources);
  }
  if (reasons.length || analysis.missingSignals?.length) {
    cautions.append(cell('strong', '待核对'), cell('p', reasons[0] || analysis.missingSignals[0]));
  }
  if (cautions.childElementCount) diagnosis.append(cautions);
  diagnosis.append(exportButton);

  function makeControl(label, action) {
    const button = cell('button', label, 'ghost small-button');
    button.type = 'button';
    button.addEventListener('click', action);
    return button;
  }

  function inService(point) { return !service || point.layer !== 'app' || service === point.source; }
  function frames() { return orderedPoints.filter(point => inService(point) && (layer === 'all' || layerKeys[layer].includes(point.layer))); }
  function frameIndex(items) {
    if (items.includes(focused)) return items.indexOf(focused);
    const at = Date.parse(focus()?.at || event.startedAt);
    const next = items.findIndex(item => Date.parse(item.at) >= at);
    return next >= 0 ? next : Math.max(0, items.length - 1);
  }
  function activateFrame(index) {
    const point = frames()[index];
    if (!point) return false;
    focused = point;
    phase = phases.some(([key]) => key === point.phase) ? point.phase : phase;
    render(true);
    return true;
  }
  function step(delta) { return activateFrame(frameIndex(frames()) + delta); }
  function stopPlayback() {
    clearInterval(playTimer);
    playTimer = null;
    playButton.textContent = '播放';
    playButton.setAttribute('aria-label', '播放事件回放');
    playButton.setAttribute('aria-pressed', 'false');
  }
  function togglePlayback() {
    if (playTimer) { stopPlayback(); return; }
    const points = frames();
    if (points.length < 2) return;
    if (!focused || frameIndex(points) === points.length - 1) activateFrame(0);
    playButton.textContent = '暂停';
    playButton.setAttribute('aria-label', '暂停事件回放');
    playButton.setAttribute('aria-pressed', 'true');
    playTimer = setInterval(() => {
      if (!panel.isConnected || panel.closest('[hidden]') || document.hidden || !step(1)) stopPlayback();
    }, 900);
  }

  function evidenceNodes(point) {
    return [point.evidenceId && `evidence:${point.evidenceId}`, point.sampleId && `sample:${point.sampleId}`,
      point.traceId && point.spanId && `span:${point.traceId}:${point.spanId}`].filter(Boolean);
  }

  function renderSelectedRelations(point) {
    const ids = new Set(point ? evidenceNodes(point) : []);
    const edges = graph.edges.filter(edge => ids.has(edge.from) || ids.has(edge.to)).slice(0, 8);
    selectedRelations.replaceChildren();
    selectedRelations.hidden = !edges.length;
    if (edges.length) selectedRelations.append(cell('strong', '当前证据关系'));
    const names = { blocked_by: '被阻塞于', same_backend_pid: '后端 PID 匹配', time_window: '同一时间窗',
      observed_in: '原始采样', calls_service: '调用服务', calls: '调用', observed_session: '观测会话',
      collected_from: '采自', observed_sql: '观测到 SQL', via_pooler: '经由连接池', compared_with: '对照样本', contains: '包含' };
    for (const edge of edges) {
      const from = graphNodes.get(edge.from), to = graphNodes.get(edge.to);
      const row = cell('p', `${from?.label || edge.from} · ${names[edge.relation] || edge.relation} · ${to?.label || edge.to}`);
      const origin = ids.has(edge.from) ? to : from;
      if (origin?.source) {
        const link = cell('a', '打开证据', 'monitor-link');
        link.href = origin.source;
        row.append(' · ', link);
      }
      selectedRelations.append(row);
    }
  }

  const phaseSelect = (name, setting, fallback) => {
    const input = cell('select');
    input.setAttribute('aria-label', name);
    for (const [key, label] of phases) input.append(new Option(label, key));
    input.value = phases.some(([key]) => key === params.get(setting)) ? params.get(setting) : fallback;
    input.addEventListener('change', () => { stopPlayback(); render(true); });
    return input;
  };
  const leftPhase = phaseSelect('对比基线阶段', 'compareLeft', 'before');
  const rightPhase = phaseSelect('对比目标阶段', 'compareRight', event.status === 'resolved' ? 'after' : replay.peak ? 'peak' : 'during');
  const diffGrid = cell('div', '', 'monitor-table');
  const diffControls = cell('div', '', 'investigation-player-controls');
  diffControls.append(cell('strong', '阶段对比'), leftPhase, rightPhase);
  compare.append(diffControls, diffGrid);

  function renderComparison() {
    const before = comparisons.get(leftPhase.value), after = comparisons.get(rightPhase.value);
    const labels = [leftPhase, rightPhase].map(select => select.selectedOptions[0].text);
    const provenance = [before, after].map((row, index) => {
      const container = cell('span', `${labels[index]} ${row?.at ? formatTime(row.at) : '缺少可比采样'}`);
      if (row?.sampleId) container.append(' · ', replaySampleLink(event.assetId, row.sampleId));
      return container;
    });
    const values = [['connections', '纳管库连接'], ['connectionUtilization', '连接告警信号（%）'],
      ['waitingSessions', '有等待事件的活跃会话'], ['blockedSessions', '纳管库阻塞会话'],
      ['sqlRegressionRatio', 'SQL 退化比值'], ['poolWaiting', '连接池等待'], ['replicationLagBytes', '复制差距（字节）']];
    const rows = values.map(([key, title]) => {
      const a = before?.metrics?.[key], b = after?.metrics?.[key];
      const format = value => Number.isFinite(value) ? Number(value.toFixed(2)) : '缺采';
      const comparable = Number.isFinite(a) && Number.isFinite(b) && key !== 'sqlRegressionRatio';
      return [title, format(a), format(b), comparable ? `${b > a ? '+' : ''}${format(b - a)}` : '—'];
    });
    rows.push(['样本中的 SQL 退化 Query ID', before?.queryId || '无对应观测', after?.queryId || '无对应观测', '—']);
    const sources = cell('div', '', 'investigation-comparison-sources'); sources.append(...provenance);
    diffGrid.replaceChildren(sources, importTable(['信号', ...labels, '变化'], rows));
  }

  function stagePoint(key) {
    const row = comparisons.get(key);
    const observation = key === 'during' ? replay.detection : key === 'after' ? replay.recovery : null;
    return row?.sampleId ? row : observation || null;
  }
  function focus() { return focused || stagePoint(phase); }
  function selectedPoints(at) {
    if (!Number.isFinite(at)) return [];
    return replay.points.filter(point => inService(point) && (layer === 'all' || layerKeys[layer].includes(point.layer)) &&
      Math.abs(Date.parse(point.at) - at) <= 300000)
      .sort((a, b) => Math.abs(Date.parse(a.at) - at) - Math.abs(Date.parse(b.at) - at)).slice(0, 16);
  }
  function pointStrength(point) {
    if (point.strength === 'direct' && (point.stage === 'recovery' || point.stage === 'detection')) return '原始观测';
    if (point.strength === 'direct' && ['linux', 'k8s', 'storage'].includes(point.layer) &&
        !supportNodes.has(`evidence:${point.evidenceId}`)) return '同期基础设施观测';
    return replayStrength[point.strength] || '待核验';
  }
  function openFocusedMonitoring(topic, point, at) {
    openEventMonitoring(event, topic, { ...point, ...phaseWindow(at) });
  }
  function phaseWindow(at) {
    const source = eventMonitoringRange(event.id);
    return source && at >= source.from && at < source.to ? source : { from: at - 300000, to: Math.max(at + 1, Math.min(Date.now(), at + 300000)) };
  }
  function selectPoint(point, key) {
    stopPlayback();
    focused = point;
    layer = key;
    render(true);
    selection.focus({preventScroll: true});
  }
  function render(save) {
    phaseControls.forEach((button, i) => button.setAttribute('aria-pressed', String(phases[i][0] === phase)));
    if (save) {
      const query = investigationParams(event.id);
      query.set('focusPhase', phase); query.set('focusLayer', layer);
      if (service) query.set('focusService', service); else query.delete('focusService');
      query.set('compareLeft', leftPhase.value); query.set('compareRight', rightPhase.value);
      const key = focused && incidentPointKey(focused);
      if (key) query.set('focusPoint', key);
      else query.delete('focusPoint');
      history.replaceState(history.state, '', `#incidents?${query}`);
    }
    const point = focus();
    const at = Date.parse(point?.sampleAt || point?.at);
    const viewport = Number.isFinite(at) ? phaseWindow(at) : null;
    const ordered = frames();
    const index = frameIndex(ordered);
    scrubber.max = String(Math.max(0, ordered.length - 1)); scrubber.value = String(index);
    scrubber.disabled = playButton.disabled = ordered.length < 2;
    previousFrame.disabled = index === 0 || !ordered.length;
    nextFrame.disabled = index >= ordered.length - 1;
    timeReadout.textContent = ordered.length ? `${formatTime(ordered[index].at)} · ${index + 1}/${ordered.length}` : '缺少可播放证据';
    scrubber.setAttribute('aria-valuetext', timeReadout.textContent);
    renderSelectedRelations(point);
    renderComparison();
    anchor.replaceChildren(document.createTextNode(viewport
      ? `${formatTime(at)} · ${formatTime(viewport.from)} 至 ${formatTime(viewport.to)}${point.sampleId ? '' : ' · 无对应原始采样'}`
      : phase === 'after' && event.status === 'open' ? '等待恢复观测' : '缺少可比采样'));
    if (grafanaLink) {
      const range = viewport || phaseWindow(Date.parse(event.startedAt));
      const params = new URLSearchParams(grafanaLink.hash.split('?')[1]);
      const source = `incidents?${investigationParams(event.id)}`;
      params.set('from', String(range.from));
      params.set('to', String(range.to));
      params.set('var-dbsphere_context', source);
      params.set('back', source);
      grafanaLink.href = '#grafana?' + params;
    }
    lanes.replaceChildren();
    const all = cell('button', '所有证据层', 'investigation-lane-filter');
    all.type = 'button';
    all.setAttribute('aria-pressed', String(layer === 'all'));
    all.addEventListener('click', () => { stopPlayback(); layer = 'all'; render(true); lanes.firstElementChild.focus(); });
    lanes.append(all);
    for (const [key, label] of layers.slice(1)) {
      const row = cell('div', '', 'investigation-lane');
      const filter = cell('button', label, 'investigation-lane-filter');
      filter.type = 'button';
      filter.setAttribute('aria-pressed', String(layer === key));
      filter.addEventListener('click', () => { stopPlayback(); layer = key; render(true); lanes.querySelector(`[data-lane="${key}"]`).focus(); });
      filter.dataset.lane = key;
      row.append(filter);
      const track = cell('div', '', 'investigation-track');
      const points = orderedPoints.filter(item => inService(item) && layerKeys[key].includes(item.layer));
      if (!points.length) track.append(cell('small', '当前选区缺采样', 'investigation-track-empty'));
      else {
        const position = time => 4 + 92 * Math.max(0, Math.min(1, (time - trackWindow.from) / (trackWindow.to - trackWindow.from)));
        const marker = cell('span', '', 'investigation-cursor');
        marker.style.left = `${position(Date.parse(point?.at) || eventStart)}%`;
        marker.setAttribute('aria-hidden', 'true');
        track.append(marker);
        const nextByPosition = new Map();
        for (const item of points) {
          const bucket = Math.round(position(Date.parse(item.at)) / 7);
          const previous = nextByPosition.get(bucket);
          if (!previous || item === focused || (previous !== focused && item.strength === 'conflict')) nextByPosition.set(bucket, item);
        }
        for (const item of nextByPosition.values()) {
          const button = cell('button', '', `investigation-dot is-${item.strength}`);
          button.type = 'button';
          button.style.left = `${position(Date.parse(item.at))}%`;
          button.title = `${replayKinds[item.kind] || item.kind} · ${formatTime(item.at)} · ${pointStrength(item)}`;
          button.setAttribute('aria-label', button.title);
          button.setAttribute('aria-pressed', String(item === focused));
          button.addEventListener('click', () => selectPoint(item, key));
          track.append(button);
        }
      }
      row.append(track, cell('small', points.length ? String(points.length) : '—', 'investigation-lane-count'));
      lanes.append(row);
    }
    selection.replaceChildren();
    selection.hidden = !point;
    selection.tabIndex = -1;
    if (point) {
      const [label, unit] = investigationMetrics[point.signal] || [point.signal, ''];
      const value = Number.isFinite(point.value) && label ? `${label} ${new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2}).format(point.value)}${unit}` : '';
      const peak = point === replay.peak;
      selection.append(cell('strong', value || (point.kind ? replayKinds[point.kind] || point.kind : '阶段采样')));
      if (peak) selection.append(cell('small', `${point.identity ? point.identity + ' · ' : ''}${point.observed} 个可比较样本${point.limited ? ` · 扫描截至 ${formatTime(point.scannedTo)}` : ''}`));
      else if (point.limitation) selection.append(cell('small', point.limitation));
      const raw = incidentPointSource(event, point);
      if (raw) selection.append(raw);
    }
    list.replaceChildren();
    if (assetServerPaging && Number.isFinite(at)) {
      const actions = cell('div', '', 'actions');
      for (const [topic, title] of [['waits', '等待趋势'], ['locks', '锁树'], ['infra', '环境趋势']]) {
        const button = cell('button', title, 'ghost small-button');
        button.type = 'button';
        button.addEventListener('click', () => openFocusedMonitoring(topic, point, at));
        actions.append(button);
      }
      if ((layer === 'infra' || layer === 'storage') && ['linux', 'k8s'].includes(allAssets.find(asset => asset.id === event.assetId)?.runtime)) {
        const disk = cell('button', '存储与容器趋势', 'ghost small-button');
        disk.type = 'button';
        disk.addEventListener('click', () => openEventStorage(event, viewport));
        actions.append(disk);
      }
      list.append(actions);
    }
    const points = selectedPoints(at);
    if (!points.length) list.append(cell('p', '此时间窗内没有可展示的证据。', 'hint'));
    for (const item of points) {
      const row = cell('div', '', 'investigation-signal');
      const label = [replayLayers[item.layer], replayKinds[item.kind] || item.kind].filter(Boolean).join(' · ');
      const pick = cell('button', label, 'investigation-pick');
      pick.type = 'button';
      pick.addEventListener('click', () => selectPoint(item, layer));
      row.append(pick, cell('small', `${formatTime(item.at)} · ${pointStrength(item)}`));
      if (item.limitation) row.append(cell('small', item.limitation));
      const raw = incidentPointSource(event, item);
      if (raw) row.append(raw);
      list.append(row);
    }
  }
  exportButton.addEventListener('click', () => {
    const clean = value => String(value ?? '').replace(/[\r\n]/g, ' ')
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\`*_{}\[\]()]/g, '\\$&');
    const point = focus();
    const at = Date.parse(point?.sampleAt || point?.at);
    const lines = ['# DbSphere 事件调查', '', clean(event.title), '',
      `事件 ID ${event.id}`, `资产 ID ${event.assetId}`,
      `阶段 ${phases.find(([key]) => key === phase)[1]} · ${Number.isFinite(at) ? formatTime(at) : '缺少可比采样'}`, ''];
    if (Number.isFinite(at)) {
      const viewport = phaseWindow(at);
      lines.push(`调查时间窗 ${formatTime(viewport.from)} — ${formatTime(viewport.to)}`, '');
    }
    const reference = item => {
      const source = item && incidentPointSource(event, item);
      return source ? `[${clean(item.sampleId || item.traceId)}](${source.href})` : '缺少原始样本';
    };
    lines.push(`调查链接 <${location.href}>`, '',
      `关键证据 ${reference(strongestSource || replay.detection)}`,
      `恢复 ${replay.recovery?.at ? formatTime(replay.recovery.at) : '待观察'} · ${reference(replay.recovery)}`, '');
    lines.push(`对照基线 ${clean(leftPhase.selectedOptions[0].text)} · ${reference(comparisons.get(leftPhase.value))}`,
      `对照目标 ${clean(rightPhase.selectedOptions[0].text)} · ${reference(comparisons.get(rightPhase.value))}`, '');
    if (primary) lines.push(`候选 ${clean(primary.hypothesis || primary.title)}`, `核查范围 ${clean(primary.limitation)}`,
      `人工结论 ${clean(primary.review?.status || '待复核')} ${clean(primary.review?.reason)}`, '');
    for (const item of selectedPoints(at)) lines.push(`- ${formatTime(item.at)} · ${clean(replayLayers[item.layer])} · ${clean(pointStrength(item))} · 证据 ${clean(item.evidenceId)} · ${reference(item)}`);
    const uri = URL.createObjectURL(new Blob([lines.join('\n')], {type: 'text/markdown;charset=utf-8'}));
    const download = document.createElement('a'); download.href = uri; download.download = `dbsphere-investigation-${event.id}.md`;
    download.click(); setTimeout(() => URL.revokeObjectURL(uri), 1000);
  });
  render(false);
  return panel;
}

function incidentReplayPanel(event, replay, analysis, aiEnabled) {
  const panel = cell('section', '', 'incident-replay');
  panel.append(cell('h4', '全链路故障回放'));
  const jump = point => {
    const topic = point.signal === 'pg.blocked_sessions' ? 'locks' : point.signal === 'pg.archive_fail_delta' ? 'backup' : { k8s: 'infra', linux: 'infra', replication: 'replication',
      pooler: 'replication', sql: 'sql' }[point.layer] || 'metrics';
    openEventMonitoring(event, topic, point);
  };
  const pointActions = point => {
    const actions = cell('div', '', 'incident-replay-actions');
    if (assetServerPaging && point.stage !== 'response' && !point.traceId) {
      const button = cell('button', '定位同窗', 'ghost small-button');
      button.type = 'button'; button.addEventListener('click', () => jump(point));
      actions.append(button);
    }
    if (point.sampleId) actions.append(replaySampleLink(event.assetId, point.sampleId));
    if (point.traceId) {
      const link = cell('a', '原始 Trace', 'monitor-link');
      link.href = `/api/assets/${event.assetId}/traces/${point.traceId}`;
      link.target = '_blank'; link.rel = 'noopener'; actions.append(link);
    }
    return actions;
  };
  const milestones = cell('div', '', 'incident-replay-milestones');
  const milestone = (label, point, empty) => {
    const item = cell('div', '', 'incident-replay-milestone');
    item.append(cell('span', label), cell('strong', point ? formatTime(point.at) : empty));
    if (point) item.append(cell('small', replayKinds[point.kind] || point.kind), pointActions(point));
    return item;
  };
  const layers = Object.keys(replay.observedLayers).map(key => replayLayers[key]).filter(Boolean);
  if (!layers.includes('应用 Trace') && analysis.traceCoverage?.spans) layers.unshift('应用 Trace');
  const scope = cell('div', '', 'incident-replay-milestone');
  scope.append(cell('span', '影响实例'), cell('strong', event.assetName || event.assetId),
    cell('small', layers.length ? layers.join(' · ') : '暂缺有原始采样的信号'),
    cell('small', aiEnabled ? '规则诊断 · 已启用可选 AI' : '规则诊断 · AI 未启用'));
  milestones.append(milestone('首次发现', replay.detection, '待确认'), scope, milestone('恢复观测', replay.recovery, '仍在处理中'));
  panel.append(milestones);

  const phases = { before: '故障前', during: '故障期间', peak: '已观测峰值', after: '恢复后' };
  if (replay.comparison?.length) {
    const values = [ ['connections', '连接'], ['blockedSessions', '阻塞会话'], ['poolWaiting', '连接池等待'],
      ['replicationLagBytes', '回放差距（字节）'], ['podUnready', 'Pod 就绪'] ];
    const comparison = cell('div', '', 'monitor-table');
    const rows = replay.peak ? [...replay.comparison.slice(0, 2), replay.peak, ...replay.comparison.slice(2)] : replay.comparison;
    comparison.append(cell('h5', '阶段采样对照'), importTable(['阶段', '记录时间', ...values.map(item => item[1]), '证据'],
      rows.map(row => [phases[row.phase], row.at ? formatTime(row.at) : '缺少可比采样',
        ...values.map(([key]) => key === 'podUnready' && row.metrics?.[key] != null
          ? (row.metrics[key] ? '未就绪' : '就绪') : row.metrics?.[key] ?? '—'),
        row.sampleId ? replaySampleLink(event.assetId, row.sampleId) : '—'])));
    panel.append(comparison);
  }

  const body = cell('div', '', 'incident-replay-rows');
  const toolbar = cell('div', '', 'incident-replay-actions');
  const label = cell('label', '证据来源 ');
  const filter = cell('select', ''); filter.setAttribute('aria-label', '回放证据来源');
  for (const [key, title] of [['', '全部'], ...Object.entries(replayLayers).filter(([key]) => replay.points.some(point => point.layer === key))]) {
    const option = cell('option', title); option.value = key; filter.append(option);
  }
  label.append(filter); toolbar.append(label); panel.append(toolbar, body);
  const filterBy = (name, values) => {
    const field = cell('select'); field.setAttribute('aria-label', name);
    for (const [value, title] of [['', '全部'], ...Object.entries(values)]) {
      const option = cell('option', title); option.value = value; field.append(option);
    }
    const caption = cell('label', `${name} `); caption.append(field); toolbar.append(caption);
    return field;
  };
  const phase = filterBy('回放阶段', phases);
  const strength = filterBy('证据判断', replayStrength);
  const state = new URLSearchParams(location.hash.split('?')[1]);
  const filters = { layer: filter, phase, strength };
  for (const [key, field] of Object.entries(filters)) {
    const value = state.get(key) || '';
    if ([...field.options].some(option => option.value === value)) field.value = value;
  }
  const share = cell('button', '复制当前证据链接', 'ghost small-button');
  const shareURL = cell('input'); shareURL.type = 'url'; shareURL.readOnly = true; shareURL.hidden = true;
  shareURL.setAttribute('aria-label', '当前证据链接');
  share.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(location.href); share.textContent = '已复制证据链接'; }
    catch { shareURL.hidden = false; shareURL.value = location.href; shareURL.select(); }
  });
  toolbar.append(share, shareURL);
  let offset = 0;
  const pageSize = 8;
  const show = () => {
    const points = replay.points.filter(point => Object.entries(filters).every(([key, field]) => !field.value || point[key] === field.value));
    body.replaceChildren();
    for (const point of points.slice(offset, offset + pageSize)) {
      const row = cell('div', '', 'incident-replay-row');
      const text = cell('div', '');
      text.append(cell('strong', `${replayLayers[point.layer]} · ${replayKinds[point.kind] || point.kind}`),
        cell('small', [formatTime(point.at), phases[point.phase], point.source, point.signal, replayStrength[point.strength]].filter(Boolean).join(' · ')));
      if (point.limitation) text.append(cell('small', point.limitation));
      row.dataset.evidenceId = point.evidenceId || '';
      row.append(text, pointActions(point));
      body.append(row);
    }
    if (!points.length) body.append(cell('p', '当前事件没有相关的原始信号记录。', 'empty'));
    if (points.length <= pageSize) return;
    const nav = cell('div', '', 'incident-replay-actions');
    const previous = cell('button', '上一页证据', 'ghost small-button');
    const next = cell('button', '下一页证据', 'ghost small-button');
    previous.disabled = offset === 0; next.disabled = offset + pageSize >= points.length;
    previous.addEventListener('click', () => { offset -= pageSize; show(); });
    next.addEventListener('click', () => { offset += pageSize; show(); });
    nav.append(previous, cell('small', `${offset + 1}–${Math.min(points.length, offset + pageSize)} / ${points.length}`), next);
    body.append(nav);
  };
  for (const field of Object.values(filters)) field.addEventListener('change', () => {
    const params = investigationParams(event.id);
    for (const key of Object.keys(filters)) params.delete(key);
    for (const [key, input] of Object.entries(filters)) if (input.value) params.set(key, input.value);
    history.replaceState(history.state, '', `#incidents?${params}`);
    share.textContent = '复制当前证据链接'; shareURL.hidden = true;
    offset = 0; show();
  });
  show();
  return panel;
}

function connectionStagePanel(report, assetId) {
  const panel = cell('section', '', 'evidence');
  const labels = { pool_acquire: '应用池获取', connect: '数据库建连', pgbouncer_queue: 'PgBouncer 排队',
    execute: '数据库执行', database_wait: 'PostgreSQL 锁等待' };
  const sources = { application: '应用 Trace', pool_sample: '目标数据库连接池采样', database_sample: '数据库锁链采样', pid_match: '调用窗内 PID 匹配' };
  const outcomes = { ok: '完成', error: '失败', timeout: '超时', waiting: '排队或等待' };
  const rows = report.rows || [];
  const filters = cell('div', '', 'actions');
  function select(title, empty, options) {
    const label = cell('label', title);
    const input = cell('select');
    for (const [value, text] of [['', empty], ...options]) {
      const option = cell('option', text); option.value = value; input.append(option);
    }
    label.append(input); filters.append(label);
    return input;
  }
  const services = [...new Set(rows.flatMap(row => [row.service, ...(row.nearbyServices || [])]).filter(Boolean))].sort();
  const service = select('服务', '全部服务', services.map(name => [name, name]));
  const stage = select('阶段', '全部阶段', Object.entries(labels));
  const result = select('状态', '全部状态', Object.entries(outcomes));
  const list = cell('div', '', 'monitor-table');
  const count = cell('p', '', 'hint'); count.setAttribute('role', 'status');
  const more = cell('button', '显示更多', 'ghost small-button'); more.type = 'button';
  let size = 12;
  function draw() {
    const match = rows.filter(row => (!service.value || row.service === service.value || row.nearbyServices?.includes(service.value))
      && (!stage.value || stage.value === row.stage) && (!result.value || result.value === row.outcome));
    count.textContent = match.length ? `显示 ${Math.min(size, match.length)} / ${match.length} 条证据` : '当前筛选下无阶段证据';
    const table = importTable(['时间', '服务 / 端点', '阶段', '状态', '当前观测值', '证据'], match.slice(0, size).map(row => {
      const metric = row.waitingClients ? `${row.waitingClients} 个等待客户端`
        : row.durationMs == null ? '锁链快照' : `${row.durationMs} ms 调用时长`;
      const pids = row.blockerPid ? ` · PID ${row.backendPid} 被 ${row.blockerPid} 阻塞` : '';
      return [formatTime(row.at), [row.service, row.endpoint].filter(Boolean).join(' / ') || '目标数据库',
        labels[row.stage], outcomes[row.outcome] || '未知', metric + pids, sources[row.source]];
    }));
    table.setAttribute('aria-label', '连接阶段证据');
    for (const [i, row] of match.slice(0, size).entries()) {
      const refs = table.tBodies[0].rows[i].lastElementChild;
      for (const [name, group, id] of [['Trace', 'traces', row.traceId], ['采样', 'samples', row.sampleId]]) {
        if (!id) continue;
        const link = cell('a', name, 'monitor-link');
        link.href = `/api/assets/${encodeURIComponent(assetId)}/${group}/${encodeURIComponent(id)}`;
        refs.append(document.createTextNode(' · '), link);
      }
      if (row.clock === 'unreliable') refs.append(cell('small', ' · 时间异常'));
      if (row.clock === 'unavailable') refs.append(cell('small', ' · 缺少接收时间'));
      if (row.nearbyServices?.length) refs.append(cell('small', ` · 同窗服务 ${row.nearbyServices.join('、')}`));
    }
    list.replaceChildren(table);
    more.hidden = size >= match.length;
  }
  for (const filter of [service, stage, result]) filter.addEventListener('change', () => { size = 12; draw(); });
  more.addEventListener('click', () => { size += 12; draw(); });
  panel.append(cell('h4', '连接阶段与等待'),
    cell('p', '应用耗时取自单次调用。PgBouncer 等待人数来自采样时刻的数据库级汇总。', 'hint'));
  if (!report.hasAppSpans) panel.append(cell('p', '当前事件窗口未取得应用客户端 Span，以下使用连接池和数据库采样。', 'hint'));
  if (report.traceAtLimit) panel.append(cell('small', '事件窗口已达到 100 条 Span 的读取上限。'));
  if (rows.length) { panel.append(filters, count, list, more); draw(); }
  return panel;
}

const traceDatabaseKinds = {
  postgresql_client:'PostgreSQL', mysql_client:'MySQL', redis_client:'Redis', etcd_client:'etcd',
  dm8_client:'达梦 DM8', kingbase_client:'金仓 V9'
};
const traceTransportNames = {http:'HTTP', grpc:'gRPC', messaging:'消息队列', database:'数据库'};
const traceServiceLabel = span => span.serviceVersion ? span.service + ' @ ' + span.serviceVersion : span.service;
const traceTransportLabel = span => [traceTransportNames[span.transport], span.messageSystem].filter(Boolean).join(' · ') || '未知';

function rawTraceDialog() {
  const dialog = cell('dialog', '', 'log-dialog log-raw');
  const content = cell('div', '');
  const close = cell('button', '返回当前事件', 'ghost');
  close.type = 'button';
  close.addEventListener('click', () => dialog.close());
  dialog.append(cell('h3', '原始 Trace'), content, close);
  async function show(assetId, traceId) {
    content.replaceChildren(cell('p', '正在读取 Trace…'));
    dialog.showModal();
    try {
      const result = await api(`/api/assets/${assetId}/traces/${traceId}`);
      if (!dialog.open) return;
      content.replaceChildren(cell('p', traceId, 'hint'), importTable(
        ['服务 / 版本','传输','Span','父 Span','开始时间','耗时 ms','状态'],
        result.spans.map(span => [traceServiceLabel(span), traceTransportLabel(span), span.spanId,
          span.parentSpanId || '根 Span', formatTime(span.start),
          String(Date.parse(span.end) - Date.parse(span.start)), span.status === 'error' ? '错误' : '正常'])));
    } catch (error) {
      if (dialog.open) content.replaceChildren(cell('p', error.message, 'warning'));
    }
  }
  return {dialog, show};
}

function traceRequestEvidence(paths, event, limited) {
  const section = cell('details', '', 'evidence');
  const rawTrace = rawTraceDialog();
  section.append(cell('summary', `查看数据库请求路径（${paths.length}）`));
  section.append(rawTrace.dialog);
  const parentStates = { complete: '父 Span 齐全', database_root: '数据库调用是当前根节点', missing_parent: '上游父 Span 未取得', cycle: '父子关系出现循环', depth_limit: '达到路径深度上限', time_conflict: '父子 Span 时间冲突' };
  const backendStates = { matched: '等待 PID 匹配', mismatch: '调用 PID 与所见等待 PID 不符', no_lock_evidence: '调用窗内无可核对的锁样本', pid_unreported: '应用未上报后端 PID', time_unreliable: '数据库 Span 时间异常' };
  const poolerStates = { mapped_endpoint: '命中配置的 PgBouncer 入口', pool_sample_observed: '命中 PgBouncer 入口且调用窗内有连接池采样', time_unreliable: '代理采样的时间关联待核对' };
  for (const path of paths) {
    const card = cell('details', '', 'evidence');
    const database = traceDatabaseKinds[path.databaseKind] || 'PostgreSQL';
    const services = path.steps.filter(step => !traceDatabaseKinds[step.kind]).map(traceServiceLabel)
      .filter((service, index, values) => index === 0 || service !== values[index - 1]);
    card.append(cell('summary', [...services, ...(path.route === 'pgbouncer' ? ['PgBouncer'] : []), database].join(' → ')));
    const status = [parentStates[path.parentState], path.clockAnomaly ? '路径包含时间异常' : '', poolerStates[path.poolerState], backendStates[path.backendState]].filter(Boolean);
    card.append(cell('p', status.join(' · ')));
    const metrics = [path.backendPid ? `上报后端 PID ${path.backendPid}` : '', path.blockerPid ? `阻塞 PID ${path.blockerPid}` : ''];
    if (metrics.some(Boolean)) card.append(cell('small', metrics.filter(Boolean).join(' · ')));
    const table = importTable(['服务 / 版本', '传输', 'Span ID', '父 Span ID', '开始时间', '耗时 ms', '采样声明', '时间检查'], path.steps.map(step => [
      traceServiceLabel(step), traceTransportLabel(step), step.spanId, step.parentSpanId || '—', formatTime(step.startedAt), String(step.durationMs),
      step.samplingProbability == null ? '未声明' : `${Number((step.samplingProbability * 100).toPrecision(4))}%`,
      { unreliable: '时间异常', unavailable: '接收时间缺失', observed: '接收时间可核对' }[step.clock]
    ]));
    table.setAttribute('aria-label', '多服务请求证据');
    const wrap = cell('div', '', 'monitor-table'); wrap.append(table); card.append(wrap);
    const refs = cell('div', '', 'actions');
    const traceButton = cell('button', '原始请求 Trace', 'ghost');
    traceButton.type = 'button';
    traceButton.addEventListener('click', () => void rawTrace.show(event.assetId, path.traceId));
    refs.append(traceButton);
    for (const [label, id] of [['后端会话证据', path.backendSampleId], ['连接池采样', path.poolerSampleId]]) {
      if (!id) continue;
      const link = cell('a', label, 'monitor-link');
      link.href = '#sample?' + new URLSearchParams({asset: event.assetId, sample: id, return: 'incidents?' + investigationParams(event.id)});
      refs.append(link);
    }
    card.append(refs);
    if (database === 'PostgreSQL') card.append(requestInfrastructurePanel(path.infrastructure, event));
    section.append(card);
  }
  if (limited) section.append(cell('small', '此处显示优先核对的 12 条路径。'));
  return section;
}

function requestInfrastructurePanel(infra, event) {
  const panel = cell('section', '', 'monitor-table');
  panel.append(cell('h4', '请求与基础设施证据'));
  const appStates = {verified: '应用 Pod UID 已通过 Kubernetes API 核对', reported: '应用 Pod UID 仅由发送方上报，待核对', unreported: '缺少应用 Pod UID'};
  const pod = infra?.appPod;
  const rows = [];
  if (pod) {
    rows.push(['应用 Pod', `${pod.namespace}/${pod.name} · ${pod.uid}`, formatTime(pod.observedAt), '已核对 UID']);
    for (const container of pod.containers || []) rows.push(['应用容器', `${container.name} · ${container.runtimeId}`, formatTime(pod.observedAt), `运行态快照 · 启动于 ${formatTime(container.startedAt)}`]);
    for (const claim of pod.pvcStates || []) rows.push(['应用 PVC / PV', [claim.name, claim.claimUid, claim.volumeName, claim.volumeUid].filter(Boolean).join(' · '),
      formatTime(pod.observedAt), claim.volumeUid ? '已核对绑定 UID' : claim.claimUid ? '已核对 PVC UID' : '卷身份缺采']);
  }
  for (const sample of infra?.samples || []) {
    const raw = cell('a', '查看原始采样', 'monitor-link');
    raw.href = '#sample?' + new URLSearchParams({asset: event.assetId, sample: sample.sampleId, return: 'incidents?' + investigationParams(event.id)});
    const relation = {same_window: '同窗采样', same_pod_uid: '同一 Pod UID', same_runtime_id: '同一容器 ID', same_claim_uid: '同一 PVC UID'};
    const layer = {linux: 'Linux 主机', kubernetes: '数据库 Pod', container: '数据库容器', volume: '数据库卷'};
    const source = cell('span', (relation[sample.relation] || '待核对') + ' · ');
    source.append(raw);
    rows.push([layer[sample.layer] || sample.layer, sample.identity || '身份缺采', formatTime(sample.at), source]);
  }
  panel.append(cell('p', appStates[infra?.appState] || '应用身份缺采', 'hint'));
  if (rows.length) panel.append(importTable(['来源', '身份', '观测时间', '证据'], rows));
  else panel.append(cell('p', '调用窗内没有可核对的基础设施采样。', 'hint'));
  for (const change of infra?.changes || []) {
    const [kind, name] = change.split(':', 2);
    const labels = {pod_replaced: '同名 Pod 的 UID 已变化', pvc_replaced: '同名 PVC 的 UID 已变化', volume_replaced: '同名 PV 的 UID 已变化'};
    if (labels[kind]) panel.append(cell('p', [labels[kind], name].filter(Boolean).join(' · '), 'warning'));
  }
  return panel;
}

function incidentImpactPanel(impact, event) {
  const panel = cell('section', '', 'evidence incident-impact');
  const members = impact.members || [];
  const history = impact.history || [];
  const resolved = members.filter(item => item.status === 'resolved').length;
  const open = members.filter(item => item.status === 'open').length;
  panel.append(cell('h4', '跨实例影响范围'),
    cell('p', `${impact.truncated ? '当前展示 ' : ''}${members.length} 个实例事件 · ${open} 个处理中 · ${resolved} 个已恢复`, 'hint'));
  const assetsInScope = new Map(members.map(member => [member.assetId, member.assetName || member.assetId]));
  const assetFilter = cell('select');
  assetFilter.setAttribute('aria-label', '筛选受影响资产');
  assetFilter.append(new Option('全部受影响资产', ''));
  for (const [id, label] of assetsInScope) assetFilter.append(new Option(label, id));
  const assetScope = investigationParams(event.id).get('impactAsset');
  if (assetsInScope.has(assetScope)) assetFilter.value = assetScope;
  const memberRows = cell('div', '', 'impact-members');
  if (assetsInScope.size > 1) panel.append(assetFilter);
  panel.append(memberRows);
  assetFilter.addEventListener('change', () => {
    const query = investigationParams(event.id);
    if (assetFilter.value) query.set('impactAsset', assetFilter.value); else query.delete('impactAsset');
    history.replaceState(history.state, '', `#incidents?${query}`);
    for (const row of memberRows.children) row.hidden = !!assetFilter.value && row.dataset.asset !== assetFilter.value;
  });
  const eventLink = (id, label) => {
    const link = cell('a', label, 'monitor-link');
    link.href = `#incidents?event=${encodeURIComponent(id)}`;
    return link;
  };
  for (const member of members) {
    const row = cell('div', '', 'evidence impact-member');
    row.dataset.asset = member.assetId;
    row.hidden = !!assetFilter.value && member.assetId !== assetFilter.value;
    const prefix = member.eventId === impact.primaryEventId ? '主事件' : '子事件';
    const times = [member.cluster, member.startedAt && `开始 ${formatTime(member.startedAt)}`,
      member.endedAt ? `结束 ${formatTime(member.endedAt)}` : member.status === 'open' ? '处理中' : member.status].filter(Boolean);
    row.append(eventLink(member.eventId, `${prefix} · ${member.assetName} · ${member.title}`), cell('span', times.join(' · '), 'hint'));
    if (member.dependency) {
      const observed = cell('p', `${member.dependency.entry} · ${routingStatus[member.dependency.signal] || member.dependency.signal} · `, 'hint');
      observed.append(replaySampleLink(member.assetId, member.dependency.sampleId));
      row.append(observed);
    }
    if (member.services?.length) row.append(cell('p', `同窗数据库失败调用 · ${member.services.map(service => `${service.name} ${service.failures} 次`).join(' · ')}`));
    memberRows.append(row);
  }
  if (history.length) {
    const details = cell('details', '', 'settings-details');
    details.append(cell('summary', '关联与拆分历史'));
    for (const item of history) {
      const line = cell('p', '', 'impact-history');
      line.append(eventLink(item.parentEventId, item.parentAsset), document.createTextNode(' → '),
        eventLink(item.childEventId, item.childAsset), document.createTextNode(
          ` · ${item.source === 'dependency' ? '共同入口观测' : '人工关联'} · ${formatTime(item.linkedAt)} · ${item.reason}`));
      if (item.unlinkedAt) line.append(document.createTextNode(` · 已拆分 ${formatTime(item.unlinkedAt)} · ${item.unlinkReason}`));
      details.append(line);
    }
    panel.append(details);
  }
  if (currentRole === 'admin') {
    const details = cell('details', '', 'settings-details');
    details.append(cell('summary', '管理事件关联'));
    const form = cell('form', '', 'form-grid routing-form');
    const field = (labelText, control) => {
      const label = cell('label', labelText);
      control.setAttribute('aria-label', labelText);
      label.append(control);
      form.append(label);
    };
    const action = document.createElement('select');
    for (const [value, label] of [['link', '关联子事件'], ['split', '拆分子事件']]) {
      const option = cell('option', label); option.value = value; action.append(option);
    }
    const parent = document.createElement('input');
    const child = document.createElement('input');
    const reason = document.createElement('input');
    parent.required = child.required = reason.required = true;
    parent.maxLength = child.maxLength = 36; reason.maxLength = 200;
    parent.value = impact.primaryEventId;
    if (event.id !== impact.primaryEventId) child.value = event.id;
    field('操作', action); field('主事件 ID', parent); field('子事件 ID', child); field('关联或拆分原因', reason);
    const submit = cell('button', '保存关联操作');
    submit.type = 'submit';
    form.append(submit);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const primary = parent.value.trim(), secondary = child.value.trim();
      if (![primary, secondary].every(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) {
        notice('请填写有效的主事件和子事件 ID。', true);
        return;
      }
      submit.disabled = true;
      try {
        await api(`/api/events/${primary}/impact`, 'POST',
          {action: action.value, childEventId: secondary, reason: reason.value.trim()});
        notice(action.value === 'link' ? '事件已关联。' : '事件已拆分。');
        if (selectedEvent === event.id) await showEvent(event.id, false);
      } catch (error) {
        notice(error.message, true);
      } finally {
        submit.disabled = false;
      }
    });
    details.append(form); panel.append(details);
  }
  return panel;
}

function eventSharingPanel(eventId) {
  const panel = cell('details', '', 'settings-details');
  panel.append(cell('summary', '事件分享'));
  const listing = cell('div', '', 'list');
  const form = cell('form', '', 'response-form operator-action');
  const hours = accessInput(form, '链接有效期（小时）', 'hours', '24', { type: 'number', min: 1, max: 168, required: true });
  const create = cell('button', '创建事件链接', 'ghost small-button');
  create.type = 'submit';
  form.append(create);
  panel.append(cell('p', '接收者登录后需要具备该事件资产的访问权限。', 'hint'), form, listing);
  const path = `/api/events/${eventId}/shares`;
  const load = async () => {
    try {
      const { shares = [] } = await api(path);
      listing.replaceChildren();
      if (!shares.length) listing.append(cell('p', '当前没有有效的分享链接。', 'empty'));
      for (const share of shares) {
        const row = cell('div', '', 'evidence');
        const link = cell('a', '打开分享链接');
        link.href = `/#shared?id=${share.id}`;
        const url = Object.assign(document.createElement('input'), { value: link.href, readOnly: true });
        url.setAttribute('aria-label', '分享链接地址');
        url.addEventListener('focus', () => url.select());
        const revoke = cell('button', '撤销链接', 'ghost small-button');
        revoke.type = 'button';
        revoke.addEventListener('click', async () => {
          revoke.disabled = true;
          try { await api(`${path}/${share.id}`, 'DELETE'); await load(); }
          catch (error) { notice(error.message, true); revoke.disabled = false; }
        });
        row.append(link, cell('p', `到期 ${formatTime(share.expiresAt)}`, 'hint'), url, revoke);
        listing.append(row);
      }
    } catch (error) { listing.replaceChildren(cell('p', error.message, 'warning')); }
  };
  panel.addEventListener('toggle', () => { if (panel.open) void load(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    create.disabled = true;
    try { await api(path, 'POST', { hours: hours.valueAsNumber }); await load(); }
    catch (error) { notice(error.message, true); }
    finally { create.disabled = false; }
  });
  return panel;
}

function eventLogSearch(event, refreshEvent) {
  const panel = cell('details', '', 'settings-details event-log-search');
  const info = cell('p', '', 'hint');
  const matches = cell('div', '', 'event-highlights');
  const refreshLogs = cell('button', '刷新同窗日志', 'ghost');
  refreshLogs.type = 'button';
  const base = '/api/log-analysis/events/' + event.id;
  const kinds = { statement: '慢 SQL', error: '错误', lock: '锁等待', deadlock: '死锁', temp: '临时文件' };
  let request = 0;
  async function load() {
    const current = ++request;
    info.textContent = '正在读取同窗日志';
    try {
      const result = await api(base + '/candidates');
      if (!panel.isConnected || current !== request) return;
      info.textContent = [formatTime(result.from) + ' – ' + formatTime(result.to), '同资产同时间窗',
        result.limited ? '显示优先级最高的 50 条' : result.records.length + ' 条'].join(' · ');
      matches.replaceChildren(...result.records.map(row => {
        const entry = cell('div', '', 'evidence');
        const state = row.caseId ? '已采纳' : row.retained ? '待核实' : '原文已到期';
        const correlation = {highgo_pid_fingerprint:'采样进程及 SQL 指纹一致',highgo_pid_time:'同窗采样进程一致'}[row.correlation];
        entry.append(cell('strong', [kinds[row.kind] || row.kind, state, formatTime(row.at)].join(' · ')),
          cell('p', [row.batch, row.database, row.application, row.process && '会话 ' + row.process,
            row.blocker && '阻塞者 ' + row.blocker, row.sqlState, row.durationMs == null ? '' : row.durationMs.toFixed(2) + ' ms',
            correlation].filter(Boolean).join(' · ')));
        if (row.sql) entry.append(cell('code', row.sql));
        const actions = cell('div', '', 'log-actions');
        if (row.retained) {
          const source = cell('a', '查看原文', 'monitor-link');
          source.href = '#logs?' + new URLSearchParams({ batch: row.batchId, source: row.id, incident: event.id });
          actions.append(source);
        }
        if (row.caseId) {
          const investigation = cell('a', '查看日志调查', 'monitor-link');
          investigation.href = '#logs?' + new URLSearchParams({ batch: row.batchId, case: row.caseId, incident: event.id });
          actions.append(investigation);
        } else if (row.retained) {
          const adopt = cell('button', '采纳到当前事件', 'ghost');
          adopt.type = 'button';
          adopt.addEventListener('click', async () => {
            adopt.disabled = true;
            try {
              await api(base + '/records', 'POST', { recordId: row.id });
              if (panel.isConnected) await refreshEvent();
            } catch(error) {
              info.textContent = error.message;
            } finally {
              adopt.disabled = false;
            }
          });
          actions.append(adopt);
        }
        entry.append(actions);
        return entry;
      }));
      if (!result.records.length) matches.append(cell('p', '同窗暂无可核对的异常日志。', 'hint'));
    } catch(error) {
      if (panel.isConnected && current === request) info.textContent = error.message;
    }
  }
  panel.append(cell('summary', '查找同窗日志'), info, refreshLogs, matches);
  panel.addEventListener('toggle', () => { if (panel.open && !request) void load(); });
  refreshLogs.addEventListener('click', () => void load());
  return panel;
}

function eventLogRetest(event) {
  const panel = cell('details', '', 'settings-details');
  const output = cell('div');
  const message = cell('p', '', 'hint');
  message.setAttribute('role', 'status');
  const route = `/api/log-analysis/events/${event.id}/retests`;
  panel.append(cell('summary', '事件内 SQL 复测'), message, output);
  const statuses = {met: '已达标', missed: '未达标', regressed: '性能回退', insufficient: '覆盖不足'};
  const select = (name, label) => {
    const wrapper = cell('label', label);
    const input = document.createElement('select');
    input.name = name;
    wrapper.append(input);
    return [wrapper, input];
  };
  const showResult = result => {
    const report = cell('section', '', 'evidence monitor-table');
    report.append(cell('h4', `${statuses[result.status]} · ${result.reason}`));
    report.append(cell('p', [`指纹 ${result.fingerprint || '未记录'}`, result.database, result.application,
      `P95 目标 ${result.targetP95Ms} ms`].filter(Boolean).join(' · '), 'hint'));
    report.append(importTable(['批次', '采样时间窗', '采集口径', '日志调用数 / 已计时', '平均 / P95', '原始记录', '执行计划'],
      [['基线', result.baseline], ['复测', result.current]].map(([label, sample]) => {
        let original = '原文缺失';
        if (sampleUUID.test(sample.recordId || '')) {
          original = cell('a', `查看${label}原文`, 'monitor-link');
          original.href = '#logs?' + new URLSearchParams({batch: sample.batchId, source: sample.recordId, incident: event.id});
        }
        let plan = '未关联';
        if (sample.plan && sampleUUID.test(sample.plan.id) && sampleUUID.test(sample.plan.assetId)) {
          plan = cell('span', `由 ${sample.plan.actor} 确认关联 · `);
          const link = cell('a', '查看计划证据', 'monitor-link');
          link.href = `/api/assets/${sample.plan.assetId}/sql-plans/${sample.plan.id}`;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          plan.append(link);
        }
        const milliseconds = value => Number.isFinite(value) ? `${value.toFixed(2)} ms` : '缺采';
        return [label, sample.from && sample.to ? `${formatTime(sample.from)} – ${formatTime(sample.to)}` : '缺采',
          [sample.coverage, sample.coverageNote].filter(Boolean).join(' · ') || '待确认',
          `${sample.calls ?? '—'} / ${sample.timed}`, `${milliseconds(sample.meanMs)} / ${milliseconds(sample.p95Ms)}`, original, plan];
      })));
    return report;
  };
  let loaded = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || loaded) return;
    loaded = true;
    message.textContent = '正在读取本事件的 SQL 调查…';
    try {
      const {cases} = await api(route);
      if (!panel.isConnected) return;
      message.textContent = cases.length ? '选择已采纳的 SQL 及同实例的两个批次。' : '请先从同窗日志采纳 SQL 到本事件。';
      if (!cases.length) { loaded = false; return; }
      const form = cell('form', '', 'log-toolbar');
      const [sqlField, sql] = select('caseId', '复测 SQL');
      const [beforeField, before] = select('baselineBatchId', '基线批次');
      const [afterField, after] = select('currentBatchId', '复测批次');
      const [beforePlanField, beforePlan] = select('baselinePlanId', '基线计划');
      const [afterPlanField, afterPlan] = select('currentPlanId', '复测计划');
      const planHint = cell('p', '选择计划即确认它属于当前 SQL。计划须与对应批次同窗。', 'hint');
      const targetField = cell('label', 'P95 目标（毫秒）');
      const target = document.createElement('input');
      target.name = 'targetP95Ms'; target.type = 'number'; target.required = true;
      target.min = '0.01'; target.max = '3600000'; target.step = 'any';
      targetField.append(target);
      const save = cell('button', '保存到原事件');
      save.type = 'submit';
      const resultPanel = cell('div');
      const setBatches = () => {
        const item = cases.find(candidate => candidate.id === sql.value);
        const choice = batch => new Option([batch.name, batch.coverageNote].filter(Boolean).join(' · '), batch.id);
        before.replaceChildren(...item.batches.map(choice));
        after.replaceChildren(...item.batches.map(choice));
        if (item.batches.some(batch => batch.id === item.baselineBatchId)) before.value = item.baselineBatchId;
        const other = item.batches.find(batch => batch.id !== before.value);
        if (other) after.value = other.id;
        for (const [field, input] of [[beforePlanField, beforePlan], [afterPlanField, afterPlan]]) {
          field.hidden = !item.plans.length;
          input.replaceChildren(new Option('未关联', ''), ...item.plans.map(plan =>
            new Option(`${formatTime(plan.at)} · Query ID ${plan.queryId}`, plan.id)));
        }
        planHint.hidden = !item.plans.length;
        save.disabled = item.batches.length < 2;
        resultPanel.replaceChildren(...item.retests.map(showResult));
      };
      sql.replaceChildren(...cases.map(item => new Option(item.sql || item.fingerprint, item.id)));
      sql.addEventListener('change', setBatches);
      setBatches();
      form.append(sqlField, beforeField, afterField, beforePlanField, afterPlanField, targetField, save);
      form.addEventListener('submit', async e => {
        e.preventDefault();
        if (before.value === after.value) { message.textContent = '请选择两个不同的批次。'; return; }
        save.disabled = true;
        try {
          const result = await api(route, 'POST', {caseId: sql.value, baselineBatchId: before.value,
            currentBatchId: after.value, targetP95Ms: Number(target.value), baselinePlanId: beforePlan.value, currentPlanId: afterPlan.value});
          if (!panel.isConnected) return;
          message.textContent = '复测结果已保存到当前事件。';
          const item = cases.find(candidate => candidate.id === result.caseId);
          item.retests = [result, ...item.retests.filter(retest => retest.id !== result.id)].slice(0, 10);
          if (item.id === sql.value) resultPanel.replaceChildren(...item.retests.map(showResult));
        } catch (error) { message.textContent = error.message; }
        finally { save.disabled = cases.find(candidate => candidate.id === sql.value).batches.length < 2; }
      });
      output.replaceChildren(form, planHint, resultPanel);
    } catch (error) { message.textContent = error.message; loaded = false; }
  });
  return panel;
}

function incidentDependencyPanel(data, event) {
  const panel = cell('section', '', 'incident-dependency');
  panel.append(cell('h4', '跨数据库调用与基础设施证据'));
  const labels = {postgres:'PostgreSQL',mysql:'MySQL',mariadb:'MariaDB',greatsql:'GreatSQL',dm8:'达梦 DM8',kingbase:'金仓 V9',opengauss:'openGauss',redis:'Redis',etcd:'etcd'};
  const millis = value => Number.isFinite(value) ? `${value.toFixed(2)} ms` : '未采集';
  const rawTrace = rawTraceDialog();
  panel.append(rawTrace.dialog);
  if (data.calls?.length) {
    const filters = cell('div', '', 'incident-dependency-filters');
    const results = cell('div', '', 'incident-dependency-results');
    const select = (label, values) => {
      const field = cell('label', label);
      const picker = cell('select', '');
      const all = cell('option', '全部'); all.value = ''; picker.append(all);
      for (const [key, name] of values) {
        const option = cell('option', name); option.value = key; picker.append(option);
      }
      field.append(picker); filters.append(field);
      picker.addEventListener('change', render);
      return picker;
    };
    const service = select('应用服务', new Map(data.calls.map(call => [call.service, call.service])));
    const engine = select('数据库引擎', new Map(data.calls.map(call => [call.engine, labels[call.engine] || call.engine])));
    const asset = select('纳管实例', new Map(data.calls.map(call => [call.assetId, call.asset])));
    function render() {
      const requests = new Map();
      for (const call of data.calls) {
        if ((service.value && service.value !== call.service) || (engine.value && engine.value !== call.engine) ||
            (asset.value && asset.value !== call.assetId)) continue;
        const key = call.traceId + ':' + call.parentId;
        if (!requests.has(key)) requests.set(key, []);
        requests.get(key).push(call);
      }
      results.replaceChildren();
      for (const group of requests.values()) {
        const chain = cell('section', '', 'incident-dependency-chain');
        const request = cell('div', '', 'incident-dependency-source');
        request.append(cell('strong', group[0].service), cell('small', `Trace ${group[0].traceId}`));
        chain.append(request);
        for (const call of group) {
          const step = cell('article', '', 'incident-dependency-step');
          step.dataset.state = call.status;
          step.append(cell('strong', `${labels[call.engine] || call.engine} · ${call.asset}`),
            cell('p', `已匹配调用端点 · ${millis(call.durationMs)} · ${call.status === 'error' ? '调用异常' : '调用完成'}`));
          const actions = cell('div', '', 'log-actions');
          const trace = cell('button', '查看 Trace', 'ghost small-button');
          trace.type = 'button'; trace.addEventListener('click', () => void rawTrace.show(call.assetId, call.traceId));
          actions.append(trace);
          if (call.sample) {
            const {linux, devices, containers, podUid, pvcs, fingerprint, evictions, hitPercent} = call.sample;
            const signals = [linux && `Linux · ${devices} 个磁盘`, podUid && `Pod ${podUid}`, pvcs && `${pvcs} 个 PVC`,
              containers && `${containers} 个容器`, fingerprint && `SQL 指纹 ${fingerprint}`,
              evictions != null && `窗口淘汰 ${evictions}`, hitPercent != null && `命中率 ${hitPercent.toFixed(1)}%`].filter(Boolean);
            step.append(cell('small', `同期采样 ${formatTime(call.sample.at)}${signals.length ? ' · ' + signals.join(' · ') : ''}`));
            actions.append(replaySampleLink(call.assetId, call.sample.id));
          } else step.append(cell('small', '该调用附近无可用原始采样'));
          step.append(actions); chain.append(step);
        }
        results.append(chain);
      }
      if (!requests.size) results.append(cell('p', '当前筛选没有调用。', 'empty'));
    }
    render();
    panel.append(filters, results, cell('small', '同组调用共享 Trace 和已观测的父 Span。同期指标需要结合原始证据核实。'));
    if (data.limited) panel.append(cell('small', '显示范围为最近 12 条 Trace、最多 64 条调用。'));
  }
  if (data.controlPlane) {
    const path = data.controlPlane;
    const chain = cell('section', '', 'incident-dependency-chain');
    for (const [label, value] of [
      ['Kubernetes API Server', path.context ? `${path.context} · etcd 请求 ${millis(path.apiMeanMs)}` : 'API Server 指标未采集'],
      ['etcd', `${path.member || '成员身份未采集'} · WAL fsync ${millis(path.walMeanMs)} · 后端提交 ${millis(path.commitMeanMs)}`],
      ['Linux 磁盘', path.linux ? `${path.linux} · ${path.devices} 个磁盘` : '主机磁盘未采集']
    ]) {
      const step = cell('article', '', 'incident-dependency-step');
      step.append(cell('strong', label), cell('p', value)); chain.append(step);
    }
    panel.append(chain, cell('small', '使用已配置的 Kubernetes Context、etcd 成员和主机关联核对同窗观测。'),
      replaySampleLink(event.assetId, path.sampleId));
  }
  return panel;
}

function riskEventComparison(event) {
  const evaluations = new Map();
  for (const entry of event.evidence || []) {
    const forecast = entry.payload?.forecast;
    if (!forecast?.metric) continue;
    if (entry.kind === 'risk_forecast') {
      evaluations.set(forecast.metric, {before: forecast});
    } else if (entry.kind === 'risk_forecast_cleared' && entry.payload.sampleId && evaluations.has(forecast.metric)) {
      evaluations.get(forecast.metric).after = forecast;
    }
  }
  if (!evaluations.size) return null;
  const panel = cell('section', '', 'incident-dependency');
  panel.append(cell('h4', '基线预警与恢复复测'));
  const evidence = reading => {
    if (!reading) return '等待恢复样本';
    const item = cell('div', riskMetricValue(reading.metric, reading.observed));
    if (reading.sampleId) item.append(document.createTextNode(' · '), replaySampleLink(event.assetId, reading.sampleId));
    return item;
  };
  panel.append(importTable(['指标','同周期中位','预警阈值','触发观测','恢复复测'], [...evaluations.entries()].map(([metric, pair]) => [
    riskMetricLabels[metric] || metric, riskMetricValue(metric, pair.before.baseline),
    riskMetricValue(metric, pair.before.threshold), evidence(pair.before), evidence(pair.after)
  ])));
  return panel;
}

async function showEvent(id, updateHash = true, monitoringReturn = '') {
  const request = ++eventRequest;
  const params = investigationParams(id);
  const back = eventMonitoringReturn(monitoringReturn) || eventMonitoringReturn(params.get('return'));
  if (back) params.set('return', back);
  if (updateHash) setView(`incidents?${params}`);
  else if (back && location.hash !== `#incidents?${params}`) history.replaceState(history.state, '', `#incidents?${params}`);
  const target = $('event-detail');
  target.replaceChildren(cell('p', '正在读取事件证据…', 'hint'));
  const { event, analysis, replay, investigation, relatedEvents = [], waitCaptures = [] } = await api(`/api/events/${id}`);
  const canRespond = ['admin', 'operator'].includes(currentRole);
  const canReviewOrders = canRespond || currentRole === 'approver';
  const [eventAudit, workOrders, aiStatus, impact, handoff, integrations, deliveryData] = await Promise.all([
    currentRole === 'admin' ? api(`/api/events/${id}/audit`).catch(() => null) : null,
    canReviewOrders ? api(`/api/events/${id}/work-orders`).catch(() => ({ orders: [] })) : { orders: [] },
    api('/api/ai/status').catch(() => ({ enabled: false })),
    replay ? api(`/api/events/${id}/impact`).catch(() => null) : null,
    canRespond ? api(`/api/events/${id}/handoff`).catch(() => null) : null,
    currentRole === 'admin' && !currentOrganization ? api('/api/live/integrations').catch(() => null) : null,
    api(`/api/events/${id}/deliveries`).catch(() => null)
  ]);
  if (request !== eventRequest) return;
  if (selectedEvent !== id) eventSection = 'evidence';
  selectedEvent = id;
  for (const button of $('event-list').querySelectorAll('[data-event-id]')) {
    button.classList.toggle('selected', button.dataset.eventId === id);
    if (button.dataset.eventId === id) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  const summary = cell('div', '', 'incident-summary');
  const recoveryLabel = replay && !replay.recovery?.sampleId ? '已关闭' : '已恢复';
  const status = cell('span', event.status === 'open' ? '处理中' : recoveryLabel, `incident-status is-${event.status}`);
  const header = cell('div', '', 'incident-card-meta');
  header.append(status, cell('span', event.assetName || allAssets.find(asset => asset.id === event.assetId)?.name || event.assetId));
  summary.append(header, cell('h3', event.title), cell('small', `开始 ${formatTime(event.startedAt)}${event.endedAt ? ` · ${recoveryLabel} ${formatTime(event.endedAt)}` : ''}`),
    cell('small', `事件 ID ${event.id}`));
  if (['availability', 'replication'].includes(event.eventGroup) || /_ha_/.test(event.eventGroup || '')) {
    const asset = allAssets.find(item => item.id === event.assetId);
    if (!asset || !['oracle', 'oceanbase', 'tidb', 'mongodb', 'clickhouse', 'doris', 'gbase', 'redis', 'etcd'].includes(asset.runtime)) summary.append(haHistoryLink(event.assetId, event));
  }
  const memberCount = new Set(impact?.members?.map(member => member.assetId)).size;
  const services = analysis.traceCoverage?.serviceImpact?.filter(service => service.errorTraces > 0).length || 0;
  const scope = [event.clusterName && `集群 ${event.clusterName}`, investigation?.database && `数据库 ${investigation.database}`,
    memberCount > 0 && `已观测 ${memberCount}${impact.truncated ? '+' : ''} 个关联实例`, services > 0 && `${services} 个服务有数据库调用失败`].filter(Boolean);
  if (scope.length) summary.append(cell('small', scope.join(' · ')));
  const storageBack = /^storage(?:\?|$)/.test(back);
  const storageIncident = storageBack || analysis?.candidates?.some(item => item.code?.startsWith('container.'));
  if (back) {
    const link = cell('a', storageBack ? '返回容器历史' : back.startsWith('live') ? '返回实时观测' :
      back.startsWith('wallboard') ? '返回监控大屏' : back.startsWith('overview') ? '返回全域总览' :
        back.startsWith('logs') ? '返回日志调查' : back.startsWith('ha-history') ? '返回主备切换与访问入口' : back.startsWith('engine-diagnosis') ?
          '返回引擎专项诊断' : back.startsWith('service-reports') ? '返回服务报告' : '返回集群同窗', 'monitor-link incident-monitor-return');
    link.href = `#${back}`;
    summary.append(link);
  }
  let grafanaLink = null;
  if (integrations?.grafana && !/^(sqlserver|oracle|oceanbase|tidb|mongodb|clickhouse|doris)_/.test(event.kind || '') &&
      !allAssets.some(item => item.id === event.assetId && ['sqlserver', 'oracle', 'oceanbase', 'tidb', 'mongodb', 'clickhouse', 'doris', 'gbase'].includes(item.runtime))) {
    const asset = allAssets.find(item => item.id === event.assetId);
    const mysql = isMySQLFamily(asset?.runtime) || /^(mysql|mariadb|greatsql)_/.test(event.kind || '');
    const dm8 = asset?.runtime === 'dm8' || event.kind?.startsWith('dm8');
    const opengauss = asset?.runtime === 'opengauss' || event.kind?.startsWith('opengauss');
    const kingbase = asset?.runtime === 'kingbase' || event.kind?.startsWith('kingbase');
    const redis = asset?.runtime === 'redis' || event.kind?.startsWith('redis');
    const etcd = asset?.runtime === 'etcd' || event.kind?.startsWith('etcd_');
    const engine = etcd ? 'etcd' : redis ? 'redis' : opengauss ? 'opengauss' : kingbase ? 'kingbase' : dm8 ? 'dm8' : mysql ? 'mysql' : 'postgres';
    const link = cell('a', '打开 Grafana 专题', 'monitor-link incident-monitor-return');
    const start = Date.parse(event.startedAt);
    const anchor = back ? new URLSearchParams(back.split('?')[1]) : null;
    const anchorStart = Date.parse(anchor?.get('from'));
    const end = Date.parse(anchor?.get('end') || anchor?.get('to'));
    const windowMinutes = Number(anchor?.get('window'));
    link.href = window.DbSphereLive.grafanaPath({ asset: event.assetId, organization: asset?.organizationId,
      cluster: asset?.clusterName, engine, event: event.id,
      eventContext: `incidents?${investigationParams(event.id)}`, container: anchor?.get('container'),
      back: `incidents?${investigationParams(event.id)}`,
      from: Number.isFinite(anchorStart) ? anchorStart : Number.isFinite(end) && windowMinutes > 0 ? end - windowMinutes * 60000 : start - 5 * 60000,
      to: Number.isFinite(end) ? end : Math.min(Date.now(), (Date.parse(event.endedAt) || Date.now()) + 5 * 60000),
      section: engine !== 'postgres' ? engine : storageIncident ? 'containerRCA' : 'waits' });
    summary.append(link);
    grafanaLink = link;
  }
  target.replaceChildren(summary);
  const sections = ['evidence', 'response', 'timeline'];
  const content = new Map(sections.map(key => [key, cell('section', '', 'incident-content')]));
  const evidencePanel = content.get('evidence');
  if (nativeOverview && currentRole === 'admin') {
    const search = eventLogSearch(event, async () => {
      if (document.body.dataset.activeView !== 'incidents' || selectedEvent !== id) return;
      await showEvent(id, false, back);
      if (document.body.dataset.activeView === 'incidents' && selectedEvent === id) {
        const updated = target.querySelector('.event-log-search');
        if (updated) updated.open = true;
        notice('日志已采纳到当前事件。');
      }
    });
    evidencePanel.append(search, eventLogRetest(event));
  }
  const responsePanel = content.get('response');
  const timelinePanel = content.get('timeline');
  const sectionBar = cell('div', '', 'section-nav incident-nav');
  sectionBar.setAttribute('aria-label', '事件工作区');
  const labels = ['根因与证据', '处置', '时间线与报告'];
  const sectionButtons = sections.map((key, index) => {
    const button = cell('button', labels[index]);
    button.type = 'button';
    button.addEventListener('click', () => activate(key));
    return button;
  });
  function activate(key) {
    eventSection = key;
    sections.forEach((item, index) => {
      sectionButtons[index].setAttribute('aria-pressed', String(item === key));
      content.get(item).hidden = item !== key;
    });
  }
  sectionBar.append(...sectionButtons);
  activate(eventSection);
  target.append(sectionBar, ...content.values());
  if (replay) evidencePanel.append(investigationPanel(event, replay, analysis, investigation, grafanaLink, impact));
  if (investigation?.connectionStages && (investigation.connectionStages.rows.length || event.kind?.includes('pgbouncer'))) {
    evidencePanel.append(connectionStagePanel(investigation.connectionStages, event.assetId));
  }
  if (investigation?.collectionGaps?.length) {
    const gaps = cell('section', '', 'evidence');
    gaps.append(cell('h4', '采集时间缺口'));
    for (const gap of investigation.collectionGaps) {
      const row = cell('p', `${formatTime(gap.since)} 至 ${formatTime(gap.until)} · 相邻样本间隔 ${gap.seconds} 秒 · `);
      row.append(replaySampleLink(event.assetId, gap.sampleId));
      gaps.append(row);
    }
    evidencePanel.append(gaps);
  }
  if (replay) evidencePanel.append(incidentReplayPanel(event, replay, analysis, aiStatus.enabled));
  if (waitCaptures.length) {
    const captures = cell('div', '', 'evidence');
    captures.append(cell('h4', '同一事件的短时等待采样'));
    for (const capture of waitCaptures) {
      const row = cell('div', '', 'actions');
      const jump = cell('button', `${formatTime(capture.startedAt)} · ${capture.observed}/${capture.expected} 帧`, 'ghost small-button');
      jump.type = 'button';
      jump.addEventListener('click', () => {
        openEventMonitoring(event, 'waits', { at: capture.startedAt, waitCaptureId: capture.id });
      });
      row.append(jump);
      captures.append(row);
    }
    evidencePanel.append(captures);
  }
  if (assetServerPaging || replay) {
    const openWindow = async (topic, point) => {
      try {
        if (!assetServerPaging) await refresh();
        if (selectedEvent !== event.id) return;
        openEventMonitoring(event, topic, point);
      } catch (error) {
        notice(error.message, true);
      }
    };
    const jump = cell('button', '查看事件时段的监控', 'ghost small-button');
    jump.type = 'button';
    jump.addEventListener('click', () => { void openWindow(); });
    const changes = cell('button', '查看同窗变更', 'ghost small-button');
    changes.type = 'button';
    changes.addEventListener('click', () => { void openWindow('changes'); });
    const actions = cell('div', '', 'actions monitor-event-jump');
    actions.append(jump, changes);
    if (['linux', 'k8s'].includes(allAssets.find(asset => asset.id === event.assetId)?.runtime)) {
      const storage = cell('button', '查看同窗存储与容器', 'ghost small-button');
      storage.type = 'button';
      storage.addEventListener('click', () => openEventStorage(event));
      actions.append(storage);
    }
    if (analysis.candidates.some(item => item.code === 'patroni_leader_anomaly')) {
      const failover = cell('button', '查看切换前后', 'ghost small-button');
      failover.type = 'button';
      failover.addEventListener('click', () => { void openWindow('replication'); });
      actions.append(failover);
    }
    const logicalCandidate = analysis.candidates.find(item => item.code === 'logical_slot_wal_retention');
    if (logicalCandidate) {
      const slot = cell('button', '查看逻辑复制槽', 'ghost small-button');
      slot.type = 'button';
      const trigger = event.evidence.find(item => item.kind === 'alert_firing' &&
        item.payload?.metric === 'pg.logical_slot_retained_bytes' && logicalCandidate.supports.includes(`sample:${item.payload.sampleId}`));
      slot.addEventListener('click', () => { void openWindow('replication', trigger && {at: trigger.observedAt, sampleId: trigger.payload.sampleId}); });
      actions.append(slot);
    }
    if (analysis.candidates.some(item => item.code === 'wal_archive_failures')) {
      const backup = cell('button', '查看备份与 WAL 证据', 'ghost small-button');
      backup.type = 'button';
      const trigger = event.evidence.find(item => item.kind === 'alert_firing' && item.payload?.metric === 'pg.archive_fail_delta');
      backup.addEventListener('click', () => { void openWindow('backup', trigger && {at: trigger.observedAt, sampleId: trigger.payload.sampleId}); });
      actions.append(backup);
    }
    if (analysis.candidates.some(item => item.code === 'vacuum_backlog')) {
      const trigger = event.evidence.find(item => item.kind === 'alert_firing' && item.payload?.metric === 'pg.vacuum_backlog_percent' &&
        item.payload.detail?.databaseOid && item.payload.detail?.tableOid);
      if (trigger) {
        const object = cell('button', '查看对象维护证据', 'ghost small-button');
        object.type = 'button';
        object.addEventListener('click', () => { void openWindow('catalog', {at: trigger.observedAt, sampleId: trigger.payload.sampleId,
          databaseOid: trigger.payload.detail.databaseOid, tableOid: trigger.payload.detail.tableOid}); });
        actions.append(object);
      }
    }
    summary.append(actions);
  }
  if (relatedEvents.length) {
    const related = document.createElement('details'); related.className = 'evidence';
    related.append(cell('summary', `查看共享原始样本的其他事件（${relatedEvents.length}）`));
    for (const item of relatedEvents) {
      const row = document.createElement('p');
      const button = cell('button', `${item.eventGroup === 'telemetry' ? '采集缺口' : '可用性'} · ${item.title} · ${item.status === 'open' ? '处理中' : '已恢复'}`, 'ghost small-button');
      button.addEventListener('click', () => showEvent(item.id));
      row.append(button, cell('small', ` 事件 ID ${item.id} · 共享样本 ${item.sharedSampleId}`));
      related.append(row);
    }
    related.append(cell('small', '共享样本表示两个事件记录了同一次采样，不证明它们具有相同根因。'));
    evidencePanel.append(related);
  }
  if (impact && (impact.members?.length > 1 || impact.history?.length || impact.members?.[0]?.dependency || currentRole === 'admin'))
    evidencePanel.append(incidentImpactPanel(impact, event));
  const diagnosis = document.createElement('div'); diagnosis.className = 'evidence';
  diagnosis.append(cell('h4', '同一事件 ID 的证据链与根因候选'));
  if (replay && currentRole === 'admin') {
    const ruleReplay = cell('a', '回放根因规则', 'monitor-link');
    const params = new URLSearchParams({ section: 'rca', event: event.id });
    if (analysis.candidates[0]?.code) params.set('rule', analysis.candidates[0].code);
    ruleReplay.href = `#alerts?${params}`; diagnosis.append(ruleReplay);
  }
  diagnosis.append(cell('p', `证据图：${analysis.graph.nodes.length} 个节点、${analysis.graph.edges.length} 条关系；${analysis.timeline.length} 条时间线记录。`));
  if (analysis.traceCoverage) {
    const coverage = analysis.traceCoverage;
    diagnosis.append(cell('small', coverage.spans
      ? `应用链路：${coverage.services.join('、')} · ${coverage.databaseSpans} 条数据服务客户端 Span。`
      : '应用链路：事件时间窗内无 Trace；数据库、Linux 与 K8S 侧诊断仍可使用。'));
    if (coverage.spans) {
      const declared = coverage.sampling;
      const rate = value => `${Number((value * 100).toPrecision(4))}%`;
      const hasRate = declared?.declaredSpans > 0 &&
        Number.isFinite(declared.minProbability) && Number.isFinite(declared.maxProbability);
      diagnosis.append(cell('small', hasRate
        ? `应用声明采样概率：${rate(declared.minProbability)}${declared.minProbability === declared.maxProbability ? '' : `–${rate(declared.maxProbability)}`}（${declared.declaredSpans}/${coverage.spans} 条 Span）；实际请求与 Trace 覆盖率未知。`
        : '应用未声明采样概率；实际请求与 Trace 覆盖率未知。'));
      const timing = coverage.clock;
      if (declared?.unknownSpans > 0) diagnosis.append(cell('small', `未声明采样概率的 Span ${declared.unknownSpans} 条。`));
      if (timing?.delayedSpans > 0) diagnosis.append(cell('small', `${timing.delayedSpans} 条 Span 在应用记录结束超过 2 分钟后收到。`));
      diagnosis.append(cell('small', timing?.futureTimestampSpans > 0
        ? `${timing.futureTimestampSpans} 条 Span 结束时间晚于 DbSphere 接收超过 1 秒，最大表观超前 ${timing.maxApparentLeadMs} ms；这些 Span 不用于跨层时间关联，实际时钟偏移仍未知。`
        : `接收时间可核对 ${timing?.timedSpans ?? 0}/${coverage.spans} 条 Span；未发现结束时间晚于接收超过 1 秒，实际时钟偏移仍未知。`));
    }
  }
  if (analysis.traceCoverage?.unresolvedParentSpans) diagnosis.append(cell('small',
    `链路断点：${analysis.traceCoverage.unresolvedParentSpans} 条 Span 的父 Span 未在当前事件窗口与显示上限内找到；可能由采样、延迟或时间窗造成。`));
  if (analysis.traceCoverage?.conflictedParentSpans) diagnosis.append(cell('small',
    `${analysis.traceCoverage.conflictedParentSpans} 条 Span 的父子关系存在时间冲突或循环。`));
  if (analysis.traceCoverage?.requestPaths?.length) {
    diagnosis.append(traceRequestEvidence(analysis.traceCoverage.requestPaths, event, analysis.traceCoverage.requestPathsAtLimit));
  }
  if (analysis.dependencies?.calls?.length || analysis.dependencies?.controlPlane) {
    diagnosis.append(incidentDependencyPanel(analysis.dependencies, event));
  }
  const riskComparison = riskEventComparison(event);
  if (riskComparison) diagnosis.append(riskComparison);
  if (analysis.traceCoverage?.serviceImpact?.length) {
    const impact = document.createElement('details'); impact.append(cell('summary', '查看应用请求关联证据'));
    for (const service of analysis.traceCoverage.serviceImpact) {
      const row = document.createElement('div'); row.className = 'evidence work-order-card';
      const signals = [
        ['数据库错误', service.errorTraces],
        ['锁等待 PID 匹配', service.lockWaitTraces],
        ['SQL 退化同指纹慢调用', service.sqlRegressionTraces]
      ].filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`);
      row.append(cell('p', `${service.service} · 同期 Trace ${service.observedTraces ?? 0} 条 · 故障信号关联 ${service.correlatedTraces ?? 0} 条`));
      row.append(cell('small', `${signals.join(' / ') || '无明确故障信号'} · Span ${service.spans} · 数据库调用 ${service.databaseSpans} · 错误 Span ${service.errorSpans} · ${formatTime(service.firstAt)} 至 ${formatTime(service.lastAt)}`));
      if (service.traceIds?.length && event.assetId) {
        const links = document.createElement('p'); links.append(cell('small', '关联 Trace：'));
        for (const traceId of service.traceIds) {
          if (!/^[0-9a-f]{32}$/.test(traceId)) continue;
          const link = document.createElement('a'); link.href = `/api/assets/${event.assetId}/traces/${traceId}`;
          link.textContent = `${traceId.slice(0, 12)}…`; link.title = traceId;
          links.append(link, document.createTextNode(' '));
        }
        row.append(links);
      }
      impact.append(row);
    }
    impact.append(cell('small', '故障信号关联指数据库客户端错误、与锁样本精确匹配的后端 PID，或 SQL 退化事件中 Query ID 与唯一指纹匹配的慢调用；沿父 Span 关联请求。这些线索不能单独证明根因。'));
    if (analysis.traceCoverage.atLimit) impact.append(cell('small', '已达到 100 条 Span 显示上限，计数可能不完整。'));
    diagnosis.append(impact);
  }
  const graphTypes = new Set(analysis.graph.nodes.map(node => node.type));
  const hasTrace = (analysis.traceCoverage?.spans ?? 0) > 0;
  const chain = document.createElement('div'); chain.className = 'flow-strip';
  const graphSteps = [
    ['应用服务', graphTypes.has('service_span'), '有上游服务 Span', hasTrace ? '缺少上游服务 Span' : '未接入 Trace'],
    ['数据库调用', graphTypes.has('db_client_span'), '有 PostgreSQL 客户端 Span', hasTrace ? '缺少数据库客户端 Span' : '未接入 Trace'],
    ['PostgreSQL', graphTypes.has('sample'), '有采样证据', '样本缺失'],
    ['会话与 SQL', ['wait', 'session', 'sql_fingerprint', 'slow_log', 'plan'].some(type => graphTypes.has(type)),
      '有等待、锁或 SQL 证据', '尚无会话或 SQL 证据'],
    ['Linux / K8S', ['linux', 'pod', 'app_pod', 'pvc', 'k8s_node'].some(type => graphTypes.has(type)),
      '有主机或容器证据', '未采集或不适用']
  ];
  if ((analysis.traceCoverage?.appPodReported ?? 0) > 0) graphSteps.splice(1, 0,
    ['应用 Pod', (analysis.traceCoverage?.appPodVerified ?? 0) > 0,
      `${analysis.traceCoverage.appPodVerified}/${analysis.traceCoverage.appPodReported} 条数据库 Span 已经 Kubernetes API 核对`,
      'OTel 已上报应用 Pod，Kubernetes API 尚未核对']);
  if (graphTypes.has('pgbouncer')) graphSteps.splice(2, 0,
    ['PgBouncer', true, '有连接池路由或采样证据', '未接入连接池']);
  for (const [title, present, available, missing] of graphSteps) {
    const step = document.createElement('div'); step.className = `flow-step ${present ? 'present' : 'missing'}`;
    step.append(cell('strong', title), cell('span', present ? available : missing));
    chain.append(step);
  }
  const coverageDetails = document.createElement('details'); coverageDetails.className = 'obs-coverage-details';
  coverageDetails.append(cell('summary', '查看分层信号覆盖与缺口'), chain);
  const graphDetails = document.createElement('details');
  graphDetails.append(cell('summary', '查看证据关系'));
  const graphNodes = new Map(analysis.graph.nodes.map(node => [node.id, node]));
  const relationLabels = {
    affects: '影响', contains: '包含', observed_in: '见于样本', collected_from: '采自',
    collected_with: '同期采集', emitted: '产生', parent_of: '父链路', calls: '调用',
    calls_service: '调用服务', via_pooler: '经由连接池', forwards_to: '转发至',
    time_window: '处于事件时间窗', time_unreliable: '时间关联待核对', query_id_matches: 'Query ID 匹配',
    same_backend_pid: '后端 PID 匹配', observed_session: '观测到会话',
    blocked_by: '被阻塞于', observed_sql: '观测到 SQL', scheduled_on: '调度于',
    originated_from: '来自应用 Pod', references_pvc: '引用 PVC', pvc_name_reported: '仅有 PVC 名称',
    observed_pvc_status: '核对 PVC 状态',
    routes_to: '路由至', compared_with: '与基线比较', hypothesizes: '提出候选',
    supported_by: '由证据支持', reviewed_by: '人工复核',
    baseline_before_event_and_log_within_event: '事前基线与事件内慢日志对应'
  };
  for (const edge of analysis.graph.edges) {
    const from = graphNodes.get(edge.from); const to = graphNodes.get(edge.to);
    const relation = cell('p', `${from?.type ?? '未知'} ${from?.label ?? edge.from} → ${relationLabels[edge.relation] ?? edge.relation} → ${to?.type ?? '未知'} ${to?.label ?? edge.to}`, 'evidence');
    if (to?.source) {
      const source = cell('a', ' · 原始数据');
      source.href = to.source;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      relation.append(source);
    }
    graphDetails.append(relation);
  }
  if (analysis.ruleSuppressedCount > 0)
    diagnosis.append(cell('p', `事件适用的规则过滤了 ${analysis.ruleSuppressedCount} 条候选。`, 'hint'));
  if (analysis.status === 'unlocated')
    diagnosis.append(cell('p', analysis.ruleSuppressedCount ? '未定位 · 当前规则条件未满足' : '未定位 · 证据不足', 'warning'));
  for (const candidate of analysis.candidates) {
    const candidateCard = cell('section', '', 'rca-candidate');
    candidateCard.append(cell('h5', candidate.title),
      cell('p', `${replayStrength[candidate.evidenceStrength] || '时间相关'} · ${candidate.limitation}`, 'rca-candidate-interpretation'));
    const facts = cell('div', '', 'rca-facts');
    if (candidate.rule && candidate.coverage) facts.append(cell('p',
      `规则 v${candidate.rule.version} · 支持引用 ${candidate.coverage.supports} · 反证 ${candidate.coverage.against} · 待核对 ${candidate.coverage.missing}`, 'hint'));
    const supports = document.createElement('details');
    supports.append(cell('summary', `查看支持证据（${candidate.supports.length} 条）`));
    for (const support of candidate.supports) {
      const node = graphNodes.get(support) ?? graphNodes.get(`evidence:${support}`);
      const row = cell('p', `${node?.type ?? '证据'} · ${node?.label ?? support}`, 'evidence');
      row.title = support;
      if (node?.source) {
        const link = cell('a', '查看原始数据'); link.href = node.source;
        link.target = '_blank'; link.rel = 'noopener noreferrer';
        row.append(document.createTextNode(' · '), link);
      }
      supports.append(row);
    }
    facts.append(supports);
    if (candidate.matchedConditions?.length) facts.append(cell('p', `匹配条件：${candidate.matchedConditions.map(item =>
      typeof item === 'string' ? item : `${item.metric ?? '条件'}：${item.observed ?? '未知'} ${item.operator ?? ''} ${item.threshold ?? ''}`).join('；')}`));
    if (candidate.against?.length) facts.append(cell('p', `反证：${candidate.against.join('；')}`));
    if (candidate.timeOrder) {
      const order = {
        before_event: '先于事件', same_window: '事件同窗', after_event: '事件开始后',
        baseline_before_event_and_log_within_event: '事前基线、事件与同期慢日志'
      }[candidate.timeOrder.relation] ?? '时间关系待核对';
      facts.append(cell('p', `时间顺序：${order} · 首次观测 ${candidate.timeOrder.firstObservedAt
        ? formatTime(candidate.timeOrder.firstObservedAt) : '未知'} · 事件开始 ${formatTime(candidate.timeOrder.eventStartedAt)}`));
    }
    if (candidate.missing.length) facts.append(cell('p', `缺失：${candidate.missing.join('；')}`));
    candidateCard.append(facts);
    if (candidate.review) candidateCard.append(cell('p', `人工${candidate.review.decision === 'confirmed' ? '确认' : '驳回'} · ${formatTime(candidate.review.at)} · ${candidate.review.reason}`, 'evidence'));
    const reviewActions = cell('div', '', 'rca-candidate-actions');
    for (const [decision, label] of [['confirmed', '确认候选'], ['rejected', '驳回候选']]) {
      const button = cell('button', label, 'ghost small-button write-action');
      button.addEventListener('click', async () => {
        const reason = window.prompt(`${label}：请填写依据（至少 5 个字符）`);
        if (reason === null) return;
        try {
          await api(`/api/events/${event.id}/rca-decision`, 'POST',
            { code: candidate.code, decision, reason });
          await showEvent(event.id);
        } catch (error) { notice(error.message, true); }
      });
      reviewActions.append(button);
    }
    candidateCard.append(reviewActions);
    diagnosis.append(candidateCard);
  }
  if (analysis.missingSignals.length) diagnosis.append(cell('small', `信号缺口：${analysis.missingSignals.join('；')}`));
  evidencePanel.append(diagnosis, window.DbSphereObservability.eventGraph(analysis.graph, event), coverageDetails, graphDetails);
  const sqlAsset = allAssets.find(asset => asset.id === event.assetId);
  if (!sqlAsset || ['linux', 'k8s', 'managed', 'mysql'].includes(sqlAsset.runtime)) {
    evidencePanel.append(statementComparisonPanel(event));
  }
  evidencePanel.append(evidenceReviewPanel(event, id => {
    activate('timeline');
    const record = timelinePanel.querySelector('#event-evidence-' + id);
    if (record) {
      const timeline = record.closest('details');
      if (timeline) timeline.open = true;
      record.tabIndex = -1;
      record.focus({preventScroll: true});
      record.scrollIntoView({block:'center'});
    }
  }));
  timelinePanel.append(window.DbSphereObservability.incidentTimeline(event));
  const reports = document.createElement('div'); reports.className = 'actions';
  for (const [format, label] of [['md', '下载事件报告 · Markdown'], ['html', '下载事件报告 · HTML']]) {
    const button = cell('button', label, 'ghost small-button');
    button.addEventListener('click', () => { window.location.href = `/api/events/${event.id}/report?format=${format}`; });
    reports.append(button);
  }
  timelinePanel.append(reports);
  timelinePanel.append(window.DbSphereServiceOperations.postmortem(event, {api, role: currentRole, formatTime,
    showSource(id) {
      const evidence = timelinePanel.querySelector('#event-evidence-' + id);
      if (!evidence) return false;
      evidence.closest('details').open = true;
      evidence.tabIndex = -1;
      evidence.focus();
      return true;
    }}));
  if (canRespond) timelinePanel.append(eventSharingPanel(event.id));
  if (deliveryData?.deliveries?.length) {
    const deliveryPanel = cell('section', '', 'response-form');
    deliveryPanel.append(cell('h4', '本事件的通知投递'));
    const labels = {pending: '待投递', delivered: '已送达', skipped: '已跳过', failed: '失败'};
    for (const item of deliveryData.deliveries) {
      const row = cell('div', '', 'list-item');
      row.append(cell('p', `${item.channel} · ${labels[item.status]} · ${item.id}`));
      if (item.status === 'failed' && canRespond) {
        const retry = cell('button', '重试本次投递', 'ghost small-button'); retry.type = 'button';
        retry.addEventListener('click', async () => {
          retry.disabled = true;
          try {
            await api(`/api/events/${event.id}/deliveries/${item.id}/retry`, 'POST');
            await showEvent(event.id);
            await refresh();
          } catch (error) { notice(error.message, true); retry.disabled = false; }
        });
        row.append(retry);
      }
      deliveryPanel.append(row);
    }
    responsePanel.append(deliveryPanel);
  }
  if (handoff) {
    const panel = cell('section', '', 'response-form');
    panel.append(cell('h4', '值班交接'));
    const assignment = handoff.assignment;
    panel.append(cell('p', assignment ? `${assignment.assignedBy} 于 ${formatTime(assignment.assignedAt)} 交接给 ${assignment.username}` : '当前事件暂无接班人。', 'hint'));
    if (assignment) panel.append(cell('p', assignment.acceptedAt ? '已接手 · ' + formatTime(assignment.acceptedAt) : '等待接班人确认', 'hint'));
    if (event.status === 'open' && assignment && !assignment.acceptedAt && assignment.username === currentUsername && currentRole === 'operator') {
      const accept = cell('button', '确认接手当前事件', 'ghost small-button');
      accept.type = 'button';
      accept.addEventListener('click', async () => {
        accept.disabled = true;
        try {
          await api(`/api/events/${event.id}/handoff/accept`, 'POST', {assignedAt: assignment.assignedAt});
          await showEvent(event.id);
        } catch (error) { notice(error.message, true); accept.disabled = false; }
      });
      panel.append(accept);
    }
    if (event.status === 'open' && handoff.eligible?.length) {
      const form = cell('form', '', 'response-form operator-action');
      const assignee = accessSelect(form, '接班人', 'accountId', handoff.eligible.map(account => [account.id, account.username]), [assignment?.accountId]);
      const note = Object.assign(document.createElement('textarea'), { required: true, minLength: 5, maxLength: 500, rows: 2 });
      accessField(form, '交接记录', note);
      const submit = cell('button', '交接当前事件', 'ghost small-button');
      submit.type = 'submit';
      form.append(submit);
      form.addEventListener('submit', async formEvent => {
        formEvent.preventDefault();
        submit.disabled = true;
        try {
          await api(`/api/events/${event.id}/handoff`, 'POST', { accountId: assignee.value, note: note.value.trim() });
          await showEvent(event.id);
        } catch (error) { notice(error.message, true); submit.disabled = false; }
      });
      panel.append(form);
    }
    responsePanel.append(panel);
  }
  if (canReviewOrders) {
    const panel = document.createElement('section'); panel.className = 'response-form';
    panel.append(cell('h4', '受控作业 · 双人审批'));
    panel.append(cell('p', '先预检作业范围和期限，独立审批通过后由管理员执行。', 'hint'));
    const eventApprovalEnabled = workOrders.approvalEnabled ?? approvalEnabled;
    if (canRespond && event.status === 'open' && eventApprovalEnabled) {
      const form = document.createElement('form'); form.className = 'response-form operator-action';
      const label = cell('label', '申请原因（5–300 字）');
      const reason = document.createElement('textarea'); reason.required = true; reason.minLength = 5;
      reason.maxLength = 300; reason.rows = 2; reason.placeholder = '说明该作业如何帮助处理当前事件';
      label.append(reason);
      const actions = new Set(['collect_once', 'inspect_once', ...(workOrders.profiles || []).map(item => item.action)]);
      const action = accessSelect(form, '作业类型', 'action', [...actions].map(id => [id, workActionLabels[id]]), ['collect_once']);
      const template = accessInput(form, '巡检模板 ID', 'templateId', 'pg_daily');
      const profile = accessSelect(form, '执行配置', 'profile', [], []);
      const expiry = accessInput(form, '审批有效期（分钟）', 'expiresMinutes', '15', { type: 'number', min: 1, max: 60, required: true });
      const timeout = accessInput(form, '最长执行时间（秒）', 'timeoutSeconds', '35', { type: 'number', min: 1, max: 35, required: true });
      const preview = cell('button', '预检与预演', 'ghost small-button'); preview.type = 'button';
      const description = cell('p', '', 'hint'); description.setAttribute('aria-live', 'polite');
      const submit = cell('button', '提交作业审批', 'ghost small-button write-action operator-action'); submit.type = 'submit';
      const path = `/api/events/${event.id}/work-orders`;
      const draft = () => ({ action: action.value, reason: reason.value.trim(),
        templateId: template.disabled ? '' : template.value.trim(), profile: profile.disabled ? '' : profile.value,
        expiresMinutes: expiry.valueAsNumber, timeoutSeconds: timeout.valueAsNumber });
      let idempotencyKey = '';
      const invalidate = () => { idempotencyKey = ''; description.textContent = ''; submit.disabled = true; };
      const configureAction = () => {
        template.disabled = action.value !== 'inspect_once';
        template.parentElement.hidden = template.disabled;
        profile.replaceChildren(...(workOrders.profiles || []).filter(item => item.action === action.value)
          .map(item => new Option(item.name, item.name)));
        profile.disabled = !profile.options.length;
        profile.parentElement.hidden = profile.disabled;
        invalidate();
      };
      action.addEventListener('change', configureAction);
      form.addEventListener('input', invalidate);
      configureAction();
      preview.addEventListener('click', async () => {
        if (!expiry.reportValidity() || !timeout.reportValidity()) return;
        const input = draft();
        preview.disabled = true;
        try {
          const result = await api(`${path}/preview`, 'POST', input);
          if (JSON.stringify(input) !== JSON.stringify(draft())) return;
          description.textContent = `${result.plan.description} · 审批有效 ${result.expiresMinutes} 分钟 · 最长执行 ${result.timeoutSeconds} 秒`;
          idempotencyKey ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
          submit.disabled = false;
        } catch (error) { notice(error.message, true); }
        finally { preview.disabled = false; }
      });
      form.append(label, preview, description, submit);
      form.addEventListener('submit', async e => {
        e.preventDefault(); submit.disabled = true;
        if (!idempotencyKey) return;
        try { await api(path, 'POST', { ...draft(), idempotencyKey }); await showEvent(event.id); }
        catch (error) { notice(error.message, true); submit.disabled = false; }
      });
      panel.append(form);
    }
    if (canRespond && !eventApprovalEnabled) panel.append(cell('p', '为当前资产配置独立审批账号后可申请受控只读采样。', 'hint'));
    if (!workOrders.orders?.length) panel.append(cell('p', '当前事件暂无工单。', 'empty'));
    for (const order of workOrders.orders || []) {
      const row = cell('div', '', 'evidence work-order-entry');
      const states = { requested: '待审批', approved: '已批准待执行', rejected: '已驳回',
        executing: '执行中', completed: '已完成', failed: '执行失败', expired: '已过期', interrupted: '执行中断，待复核' };
      const actionLabel = workActionLabels[order.action] || order.action;
      row.append(cell('p', `${states[order.status] || order.status} · ${actionLabel} · ${order.reason}`),
        cell('small', `工单 ${order.id} · 申请人 ${order.requestedBy} · 申请时间 ${formatTime(order.requestedAt)} · 到期 ${formatTime(order.expiresAt)}`));
      if (order.plan) row.append(cell('small', `${order.plan.description} · ${order.timeoutSeconds} 秒上限`));
      if (order.approvedBy) row.append(cell('small', `审批人 ${order.approvedBy}`));
      if (order.result?.sampleId) {
        const sample = cell('a', `查看原始样本 ${order.result.sampleId}`);
        sample.href = `/api/assets/${event.assetId}/samples/${order.result.sampleId}`;
        row.append(sample);
        if (order.result.sampleStatus) row.append(cell('small', `采样状态 ${order.result.sampleStatus}`));
      }
      if (order.result?.inspectionRunId) {
        const report = cell('a', '下载巡检报告');
        report.href = `/api/inspection-runs/${order.result.inspectionRunId}/report`;
        row.append(report);
      }
      if (order.result?.restoredDatabase) row.append(cell('small',
        `恢复库 ${order.result.restoredDatabase} · 恢复点前标记${order.result.expectedPresent ? '存在' : '缺失'} · 后续标记${order.result.laterMarkerAbsent ? '未出现' : '存在'}`));
      if (order.result?.errorCode) row.append(cell('small', workErrorLabels[order.result.errorCode] || order.result.errorCode));
      if (currentRole === 'approver' && order.status === 'requested' && order.requestedBy !== currentUsername) {
        for (const [action, label] of [['approve', '批准'], ['reject', '驳回']]) {
          const button = cell('button', label, 'ghost small-button approval-action');
          button.addEventListener('click', async () => {
            button.disabled = true;
            try { await api(`/api/work-orders/${order.id}/${action}`, 'POST'); await showEvent(event.id); }
            catch (error) { notice(error.message, true); button.disabled = false; }
          });
          row.append(button);
        }
      }
      if (currentRole === 'admin' && order.status === 'approved') {
        const execute = cell('button', `执行已审批的${actionLabel}`, 'ghost small-button write-action');
        execute.addEventListener('click', async () => {
          execute.disabled = true;
          try { await api(`/api/work-orders/${order.id}/execute`, 'POST'); await showEvent(event.id); await refresh(); }
          catch (error) { notice(error.message, true); execute.disabled = false; }
        });
        row.append(execute);
      }
      panel.append(row);
    }
    responsePanel.append(panel);
  }
  if (currentRole === 'admin') {
    const auditDetails = document.createElement('details'); auditDetails.className = 'settings-details';
    auditDetails.append(cell('summary', '查看该事件的操作记录'));
    const auditList = document.createElement('div'); auditList.className = 'list';
    renderAdminAudit(eventAudit?.entries, auditList);
    auditDetails.append(auditList); timelinePanel.append(auditDetails);
  }
  if (event.acknowledgedAt) responsePanel.prepend(cell('p', `事件已于 ${formatTime(event.acknowledgedAt)} 确认。`));
  else if (event.status === 'open' && canRespond) {
    const acknowledge = cell('button', '确认事件', 'ghost small-button write-action operator-action');
    acknowledge.addEventListener('click', async () => {
      try { await api(`/api/events/${event.id}/ack`, 'POST'); await showEvent(event.id); await refresh(); }
      catch (error) { notice(error.message, true); }
    });
    responsePanel.prepend(acknowledge);
  }
  const responseForm = document.createElement('form'); responseForm.className = 'response-form operator-action';
  responseForm.append(cell('h4', '处置与恢复验证'));
  const recoverySamples = cell('div', '', 'actions');
  const comparison = new Map((replay?.comparison || []).map(point => [point.phase, point]));
  const verifiedAfter = [replay?.recovery, comparison.get('after')].find(point => point?.sampleId);
  for (const [label, point] of [['故障前采样', comparison.get('before')], ['峰值采样', replay?.peak], ['恢复后采样', verifiedAfter]]) {
    if (point?.sampleId) recoverySamples.append(incidentPointSource(event, point, label));
  }
  if (recoverySamples.childElementCount) responseForm.append(recoverySamples);
  const phaseLabel = cell('label', '记录类型');
  const phase = document.createElement('select');
  for (const [value, label] of [['diagnosis', '诊断记录'], ['mitigation', '处置记录'], ['handoff', '值班交接'], ['false_positive', '误报复核'],
    ['recovery_verification', '恢复验证']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label;
    if (value === 'recovery_verification' && event.status !== 'resolved') option.disabled = true;
    phase.append(option);
  }
  phaseLabel.append(phase);
  const noteLabel = cell('label', '处理记录（5–500 字）');
  const note = document.createElement('textarea'); note.required = true; note.minLength = 5; note.maxLength = 500;
  note.rows = 3; note.placeholder = '记录核查、处置或恢复验证依据'; noteLabel.append(note);
  const sampleLabel = cell('label', '成功采样 ID');
  const sample = document.createElement('input'); sample.placeholder = '恢复后成功采样的 UUID';
  sample.value = verifiedAfter?.sampleId || [...event.evidence].reverse().find(item =>
    ['collection_recovered', 'alert_recovered'].includes(item.kind) && item.payload?.sampleId)?.payload.sampleId || '';
  sampleLabel.append(sample);
  const syncPhase = () => { sampleLabel.hidden = phase.value !== 'recovery_verification';
    sample.required = phase.value === 'recovery_verification'; };
  phase.addEventListener('change', syncPhase); syncPhase();
  const saveResponse = cell('button', '保存到事件时间线'); saveResponse.type = 'submit';
  responseForm.append(phaseLabel, noteLabel, sampleLabel, saveResponse);
  responseForm.addEventListener('submit', async formEvent => {
    formEvent.preventDefault();
    try {
      await api(`/api/events/${event.id}/response`, 'POST', {
        phase: phase.value, note: note.value.trim(), sampleId: sampleLabel.hidden ? '' : sample.value.trim()
      });
      notice('处理记录已保存到当前事件。'); await showEvent(event.id); await refresh();
    } catch (error) { notice(error.message, true); }
  });
  if (canRespond) responsePanel.append(responseForm);
  if (currentRole === 'viewer' && !event.acknowledgedAt)
    responsePanel.append(cell('p', '此账号可以查看已记录的处置和恢复验证。', 'hint'));
  const condensedTimeline = event.evidence.length > 12;
  const highlights = document.createElement('div'); highlights.className = 'event-highlights';
  if (condensedTimeline) highlights.append(cell('h4', '关键时间节点'));
  const timeline = document.createElement('details'); timeline.className = 'settings-details event-timeline';
  timeline.open = !condensedTimeline;
  timeline.append(cell('summary', `完整证据时间线（${event.evidence.length} 条）`));
  const timelineEntries = document.createElement('div'); timeline.append(timelineEntries);
  if (condensedTimeline) timelinePanel.append(highlights);
  timelinePanel.append(timeline);
  let highlightCount = 0;
  let highlightedNoLeader = false;
  const logEvidenceID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  for (const evidence of event.evidence) {
    let text = evidence.payload.error || evidence.payload.sampleId || '';
    if (evidence.kind === 'k8s_state') text = k8sStateText(evidence.payload);
    if (evidence.kind === 'root_cause_candidate') text = `${evidence.payload.hypothesis} · 置信度 ${evidence.payload.confidence}。${evidence.payload.limitation}`;
    if (evidence.kind === 'log_record') text = [evidence.payload.code, evidence.payload.rootReason, evidence.payload.confidence].filter(Boolean).join(' · ');
    if (evidence.kind === 'log_retest') {
      const state = { met: '已达标', missed: '未达标', regressed: '性能回退', insufficient: '覆盖不足' };
      text = [state[evidence.payload.code], '目标 ' + evidence.payload.targetP95Ms + ' ms',
        evidence.payload.currentP95Ms == null ? '' : '复测 P95 ' + evidence.payload.currentP95Ms + ' ms'].filter(Boolean).join(' · ');
    }
    if (evidence.kind === 'linux_state') text = evidence.payload.status === 'ok'
      ? `Linux 内存已用 ${evidence.payload.memory?.usedPercent ?? '未知'}%；负载 ${evidence.payload.cpu?.load1 ?? '未知'}`
      : evidence.payload.reason || evidence.payload.status;
    if (evidence.kind === 'pgbouncer_state') text = evidence.payload.status === 'ok'
      ? `${evidence.payload.pools?.length || 0} 个连接池；等待客户端 ${(evidence.payload.pools || []).reduce((sum, pool) => sum + pool.clientWaiting, 0)}`
      : evidence.payload.reason || evidence.payload.status;
    if (evidence.kind === 'patroni_state') text = evidence.payload.status === 'ok'
      ? `leader ${evidence.payload.leaderCount} 个；其他成员 ${evidence.payload.replicaCount} 个`
      : evidence.payload.reason || evidence.payload.status;
    if (evidence.kind === 'routing_observed') text = `${routingStatus[evidence.payload.detail?.status] || '入口状态更新'} · ${evidence.payload.sampleId}`;
    if (evidence.kind === 'postgres_ha_read_entry') {
      const route = evidence.payload.route;
      text = [route?.entry, routingStatus[route?.status], route?.probe?.backend, routingRoles[route?.probe?.role] || '角色缺采'].filter(Boolean).join(' · ');
    }
    if (evidence.kind.startsWith('alert_')) {
      const alert = evidence.payload;
      const prefix = `${alert.ruleId || '规则'} · ${alert.source || '未知来源'}`;
      if (evidence.kind === 'alert_firing') {
        text = `${prefix} · ${formatAlertValue(alert.metric, alert.value)} ${alert.operator || ''} ${formatAlertValue(alert.metric, alert.threshold)}`;
      } else if (evidence.kind === 'alert_recovered') {
        text = `${prefix} · 已恢复；先前告警值 ${formatAlertValue(alert.metric, alert.value)}`;
      } else {
        const labels = { alert_signal_missing: '指标暂不可用', alert_disabled: '规则已停用',
          alert_suppressed: '通知已静默', alert_unsuppressed: '通知静默结束',
          alert_recovery_pending: '开始观察恢复', alert_recovery_cancelled: '异常再次出现' };
        text = `${prefix} · ${labels[evidence.kind] || evidence.kind}`;
      }
      if (alert.sampleId) text += ` · 样本 ${alert.sampleId}`;
      if (alert.ruleRevisionId) text += ` · 规则修订 ${alert.ruleRevisionId}`;
      if (alert.detail?.status && alert.metric === 'routing.entry_fault')
        text += ` · ${routingStatus[alert.detail.status] || alert.detail.status}`;
      if (alert.reason) text += ` · ${alert.reason}`;
      if (alert.silenceId) text += ` · 静默窗 ${alert.silenceId}`;
    }
    if (evidence.kind === 'event_acknowledged') text = `${evidence.payload.actor || '管理员'} 已确认事件`;
    if (evidence.kind === 'notification_delivery' || evidence.kind === 'notification_retry') {
      const delivery = evidence.payload;
      const status = {pending: '等待重试', delivered: '已送达', skipped: '已跳过', failed: '失败'}[delivery.status] || delivery.status;
      text = [`${delivery.channel} · ${status}`, `投递 ID ${delivery.deliveryId}`,
        delivery.attempt && `第 ${delivery.attempt} 次`, delivery.nextAttemptAt && `下次 ${formatTime(delivery.nextAttemptAt)}`].filter(Boolean).join(' · ');
    }
    const external = ['external_alert_firing', 'external_alert_resolved', 'external_ticket_linked', 'external_ticket_receipt'].includes(evidence.kind);
    const risk = evidence.kind === 'risk_forecast' || evidence.kind === 'risk_forecast_cleared';
    if (risk) text = evidence.payload.title || riskMetricLabels[evidence.payload.metric] || '风险信号';
    if (external) {
      const input = evidence.payload;
      const ticketStates = { acknowledged: '已确认', in_progress: '处理中', resolved: '已解决', reopened: '重新打开' };
      text = [input.source, input.externalId, input.title, ticketStates[input.state],
        input.receiptId && `回执 ${input.receiptId}`, input.deliveryId && `原投递 ${input.deliveryId}`,
        input.externalOwner && `外部负责人 ${input.externalOwner}`, input.localOwner && `值班人 ${input.localOwner}`].filter(Boolean).join(' · ');
    }
    if (evidence.kind === 'rca_decision') text = `${evidence.payload.actor || '管理员'} ${evidence.payload.decision === 'confirmed' ? '确认' : '驳回'} ${evidence.payload.code}：${evidence.payload.reason}`;
    if (evidence.kind === 'ai_invocation') text = `${evidence.payload.actor === 'auto' ? '自动' : '手动'}${evidence.payload.purpose === 'question' ? '提问' : '摘要'} · ${evidence.payload.model || '模型'} ${evidence.payload.status === 'success' ? '已给出待核验建议' : evidence.payload.status === 'pending' ? '分析中' : '分析失败'} · 引用证据 ID：${evidence.payload.evidenceIds?.join('、') || '无'}`;
    if (evidence.kind === 'ai_advisory') text = `AI 待核验建议：${evidence.payload.summary || ''} · 不确定性：${evidence.payload.uncertainty || ''} · 待检查：${evidence.payload.suggestedChecks?.join('；') || '无'} · 证据 ID：${evidence.payload.evidenceIds?.join('、') || '无'}`;
    if (evidence.kind === 'ai_evidence_review') text = (evidence.payload.result?.model || '模型') + ' · ' +
      (evidence.payload.result?.claims?.length || 0) + ' 条带引用的审核结论';
    if (evidence.kind === 'statement_retest') text = `${evidence.payload.source} · ${evidence.payload.fingerprint}`;
    if (evidence.kind === 'change_review') text = [evidence.payload.externalId, evidence.payload.actor, evidence.payload.note].filter(Boolean).join(' · ');
    if (evidence.kind === 'change_receipt') text = [evidence.payload.externalId, evidence.payload.receiptId, evidence.payload.state].filter(Boolean).join(' · ');
    if (evidence.kind === 'restore_drill') text = [evidence.payload.actor, evidence.payload.note].filter(Boolean).join(' · ');
    if (evidence.kind === 'event_handoff') text = evidence.payload.action === 'accepted' ?
      `${evidence.payload.actor} 已确认接手` : `${evidence.payload.actor} 交接给 ${evidence.payload.assignedTo} · ${evidence.payload.note}`;
    if (evidence.kind === 'work_order_requested') text = `${evidence.payload.actor || '管理员'} 申请${workActionLabels[evidence.payload.action] || '受控作业'} ${evidence.payload.workOrderId} · ${evidence.payload.reason}`;
    if (evidence.kind === 'work_order_decision') text = `${evidence.payload.actor || '独立审批账号'} ${evidence.payload.decision === 'approved' ? '批准' : '驳回'}工单 ${evidence.payload.workOrderId}`;
    if (evidence.kind === 'work_order_executed') text = `${evidence.payload.actor || '管理员'} 执行工单 ${evidence.payload.workOrderId} · ${evidence.payload.status === 'completed' ? '已完成' : workErrorLabels[evidence.payload.errorCode] || '执行失败'}${evidence.payload.sampleId ? ' · 样本 ' + evidence.payload.sampleId : ''}`;
    if (evidence.kind === 'operator_response' || evidence.kind === 'recovery_verified') {
      const responseLabels = {diagnosis: '诊断', mitigation: '处置', handoff: '值班交接', false_positive: '误报复核', recovery_verification: '恢复验证'};
      text = `${evidence.payload.actor || '管理员'} · ${responseLabels[evidence.payload.phase] || '处置'} · ${evidence.payload.note}${evidence.payload.sampleId ? ` · 成功采样 ${evidence.payload.sampleId}` : ''}`;
      responsePanel.append(cell('p', `${formatTime(evidence.observedAt)} · ${text}`, 'evidence'));
    }
    const label = evidence.kind === 'change_review' ? (evidence.payload.phase === 'recovery' ? '变更回退核对' : '上线后复核') :
      evidence.kind === 'change_receipt' ? '外部变更回执' : evidence.kind === 'restore_drill' ? '备份恢复演练' :
      evidence.kind === 'opengauss_lock_wait' ? replayKinds[evidence.kind] :
      evidence.kind === 'log_record' ? '日志原始证据' : ['log_retest', 'statement_retest'].includes(evidence.kind) ? '调优复测' :
      external || risk || evidence.kind === 'ai_evidence_review' ? replayKinds[evidence.kind] : evidence.kind;
    const row = cell('p', `${formatTime(evidence.observedAt)} · ${label} · ${text}`, 'evidence');
    row.id = 'event-evidence-' + evidence.id;
    if (evidence.kind === 'restore_drill' && sampleUUID.test(evidence.payload.drillId || '')) {
      const drill = cell('a', '查看恢复演练', 'monitor-link');
      drill.href = '#assets?' + new URLSearchParams({asset:event.assetId, drill:evidence.payload.drillId});
      row.append(' · ', drill);
      if (sampleUUID.test(evidence.payload.sampleId || '')) {
        const raw = cell('a', '恢复原始采样', 'monitor-link');
        raw.href = '#sample?' + new URLSearchParams({asset:event.assetId, sample:evidence.payload.sampleId,
          return:'incidents?' + investigationParams(event.id)});
        row.append(' · ', raw);
      }
    }
    if (['change_review', 'change_receipt'].includes(evidence.kind) && sampleUUID.test(evidence.payload.changeId || '')) {
      const order = cell('a', '查看变更单', 'monitor-link');
      order.href = '#assets?' + new URLSearchParams({asset:event.assetId, change:evidence.payload.changeId});
      row.append(' · ', order);
      for (const [sampleId, title] of [[evidence.payload.baseline?.sampleId, '基线原始采样'], [evidence.payload.sampleId, '复核原始采样']]) {
        if (!sampleUUID.test(sampleId || '')) continue;
        const link = cell('a', title, 'monitor-link');
        link.href = '#sample?' + new URLSearchParams({asset:event.assetId, sample:sampleId, return:'incidents?' + investigationParams(event.id)});
        row.append(' · ', link);
      }
    }
    if (evidence.kind === 'statement_retest') {
      for (const [window, name] of [[evidence.payload.baseline, '基准期原始采样'], [evidence.payload.current, '复测原始采样']]) {
        if (!sampleUUID.test(window?.lastSampleId || '')) continue;
        const link = cell('a', name, 'monitor-link');
        link.href = '#sample?' + new URLSearchParams({asset: event.assetId, sample: window.lastSampleId,
          return: 'incidents?' + investigationParams(event.id)});
        row.append(' · ', link);
      }
      const button = cell('button', '查看对比依据', 'ghost small-button');
      button.type = 'button';
      button.addEventListener('click', () => {
        activate('evidence');
        const report = $('event-statement-comparison');
        if (!report) return;
        report.dataset.retestTarget = evidence.id;
        report.open = true;
        (report.querySelector(`[data-retest="${evidence.id}"]`) || report).scrollIntoView({block:'nearest'});
      });
      row.append(button);
    }
    const recoverySample = evidence.kind === 'alert_recovered' || evidence.kind === 'collection_recovered';
    if (evidence.payload.cloudStatus) {
      const cloudOffset = evidence.payload.offsetSeconds;
      const reading = Number.isFinite(cloudOffset) ? ` · 与数据库采样相差 ${cloudOffset} 秒` : '';
      row.append(cell('p', `CloudWatch ${rdsCloudStatus(evidence.payload.cloudStatus)}${reading}`, 'hint'));
    }
    if ((recoverySample || ['collection_error', 'alert_firing', 'alert_suppressed', 'opengauss_lock_wait', 'sqlserver_lock_wait', 'oracle_lock_wait', 'oracle_tablespace_capacity', 'oceanbase_request_latency', 'tidb_transaction_wait', 'mongodb_primary_election', 'mongodb_replica_lag', 'clickhouse_replica_backlog', 'clickhouse_disk_capacity', 'rds_cloudwatch_gap', 'postgres_ha_read_entry', 'mysql_ha_entry', 'mysql_ha_replication', 'mariadb_ha_entry', 'mariadb_ha_replication', 'sqlserver_ha_entry', 'sqlserver_ha_replication', 'greatsql_ha_entry', 'greatsql_ha_group'].includes(evidence.kind)) &&
        sampleUUID.test(evidence.payload.sampleId || '')) {
      const label = recoverySample ? '查看恢复采样' : '查看触发采样';
      const link = cell('a', label, 'monitor-link');
      link.href = '#sample?' + new URLSearchParams({asset: event.assetId, sample: evidence.payload.sampleId,
        return: 'incidents?' + investigationParams(event.id)});
      row.append(' · ', link);
    }
    if (risk && evidence.payload.sampleId) row.append(document.createTextNode(' · '), replaySampleLink(event.assetId, evidence.payload.sampleId));
    if (evidence.kind === 'log_record' && logEvidenceID.test(evidence.payload.batchId || '') && logEvidenceID.test(evidence.payload.recordId || '')) {
      const link = cell('a', '查看原始记录', 'monitor-link');
      link.href = '#logs?' + new URLSearchParams({ batch: evidence.payload.batchId, source: evidence.payload.recordId, incident: event.id });
      row.append(document.createTextNode(' · '), link);
    }
    if (evidence.kind === 'log_retest' && logEvidenceID.test(evidence.payload.batchId || '') && logEvidenceID.test(evidence.payload.caseId || '')) {
      const link = cell('a', '查看复测记录', 'monitor-link');
      link.href = '#logs?' + new URLSearchParams({ batch: evidence.payload.batchId, case: evidence.payload.caseId, incident: event.id });
      row.append(document.createTextNode(' · '), link);
    }
    if (external && evidence.payload.url?.startsWith('https://')) {
      const link = cell('a', '打开外部记录', 'monitor-link');
      link.href = evidence.payload.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(document.createTextNode(' · '), link);
    }
    timelineEntries.append(row);
    const noLeader = evidence.kind === 'patroni_state' && evidence.payload?.leaderCount === 0;
    if (condensedTimeline && highlightCount < 8 && (
      evidence.kind === 'alert_firing' || evidence.kind === 'alert_recovered' || evidence.kind === 'collection_recovered' ||
      evidence.kind === 'recovery_verified' || evidence.kind === 'root_cause_candidate' || evidence.kind === 'log_record' ||
      external || risk || (noLeader && !highlightedNoLeader))) {
      const highlight = row.cloneNode(true);
      highlight.removeAttribute('id');
      highlights.append(highlight);
      highlightCount++;
      if (noLeader) highlightedNoLeader = true;
    }
  }
  if (condensedTimeline && !highlightCount) highlights.append(cell('p', '暂无可提炼的关键节点，请展开完整证据时间线。', 'empty'));
}

async function boot() {
  const session = await api('/api/session');
  if (workspaceData.session !== (session.csrf || null)) {
    wallboard.reset();
    workspaceData = { session: session.csrf || null, loaded: false, pending: null, runtime: undefined };
    organizations = [];
  }
  if (session.csrf !== csrf) {
    $('asset-import-panel').dispatchEvent(new Event('onboarding-reset'));
    aiModelRequest++;
    aiModelSettings = null;
    aiModelForm.reset();
    aiModelFields.disabled = true;
    $('ai-model-status').textContent = '';
    readinessRetry = [];
    readinessSelection.clear();
    $('asset-readiness-results').replaceChildren();
    $('asset-retry-readiness').hidden = true;
  }
  csrf = session.csrf;
  currentRole = session.authenticated ? (session.role || 'admin') : null;
  currentUsername = session.username || '';
  currentOrganization = session.organizationId || '';
  oidcEnabled = session.oidcEnabled === true;
  approvalEnabled = session.approvalEnabled === true;
  viewerScoped = session.authenticated && session.viewerScoped === true;
  document.body.dataset.role = currentRole || '';
  document.body.dataset.organizationScope = String(!!currentOrganization);
  $('role-label').textContent = [currentUsername, session.organizationName, accessRoleLabels[currentRole]].filter(Boolean).join(' · ');
  $('oidc-login').hidden = !oidcEnabled || session.authenticated;
  const emergencyNote = $('emergency-admin-note');
  emergencyNote.hidden = session.authenticated || !session.emergencyAdmin;
  emergencyNote.textContent = session.emergencyOpen ? '本机应急管理员登录窗口已开启。' : '本机应急管理员登录窗口尚未开启。';
  $('scoped-asset-export').hidden = !currentUsername || !viewerScoped;
  $('role-label').hidden = !session.authenticated;
  $('login-panel').hidden = session.authenticated;
  $('workspace').hidden = !session.authenticated;
  if (!session.authenticated) {
    showOverview(false);
    wallboard.setVisible(false);
    logAnalysis.show(false);
  }
  $('logout').hidden = !session.authenticated;
  const initialization = $('initial-admin-note');
  initialization.hidden = !session.setupRequired;
  if (session.setupRequired) {
    initialization.textContent = session.setupLocal ? '使用初始管理员 admin 登录，并设置新的管理员密码。'
      : '请从部署主机的本机地址完成管理员初始化。';
    if (session.setupLocal && !$('login-form').elements.username.value) $('login-form').elements.username.value = 'admin';
  }
  const ssoError = new URLSearchParams(location.search).get('sso');
  if (ssoError && !session.authenticated) {
    $('login-error').textContent = ssoError === 'unlinked' ? '该身份没有可用的 DbSphere 授权。' :
      ssoError === 'unavailable' ? '企业身份源暂不可用。请联系平台管理员。' : '单点登录未通过验证。';
  }
  if (session.authenticated) {
    const runtime = await api('/api/version').catch(() => null);
    updateRuntime(runtime);
    setView(location.hash.slice(1), false);
    if (document.body.dataset.activeView !== 'grafana' &&
        (!nativeOverview || !['overview', 'live', 'wallboard', 'logs'].includes(document.body.dataset.activeView))) await prepareWorkspace();
  }
}

for (const button of document.querySelectorAll('[data-nav]')) button.addEventListener('click', () => setView(button.dataset.nav));
for (const button of document.querySelectorAll('[data-open-view]')) button.addEventListener('click', () => setView(button.dataset.openView));
for (const bar of document.querySelectorAll('.section-nav')) {
  for (const button of bar.querySelectorAll('[data-section]')) {
    button.addEventListener('click', () => showSection(bar.dataset.view, button.dataset.section));
  }
}
$('asset-add').addEventListener('click', async () => {
  if (!workspaceData.loaded) {
    try { await prepareWorkspace(); }
    catch (error) { notice(error.message, true); return; }
    if (document.body.dataset.activeView !== 'assets') return;
  }
  resetEdit();
  const field = $('asset-organization-field');
  const select = field.querySelector('select');
  field.hidden = !!currentOrganization || organizations.length < 2;
  select.disabled = field.hidden;
  select.replaceChildren(...organizationOptions().map(([id, name]) => new Option(name, id, id === defaultOrganizationID, id === defaultOrganizationID)));
  $('asset-dialog').showModal();
});
$('asset-close').addEventListener('click', resetEdit);
$('asset-dialog').addEventListener('cancel', event => {
  event.preventDefault();
  resetEdit();
});
$('asset-search').addEventListener('input', resetAssetPage);
$('asset-runtime').addEventListener('change', resetAssetPage);
$('asset-prev').addEventListener('click', () => {
  if (assetPageIndex > 0) { assetPageIndex--; loadAssetPage().catch(error => notice(error.message, true)); }
});
$('asset-next').addEventListener('click', () => {
  if (assetCursors[assetPageIndex + 1]) {
    assetPageIndex++; loadAssetPage().catch(error => notice(error.message, true));
  }
});
$('event-search').addEventListener('input', resetEventPage);
$('event-status').addEventListener('change', resetEventPage);
$('event-prev').addEventListener('click', () => {
  if (eventPageIndex > 0) { eventPageIndex--; loadEventPage().catch(error => notice(error.message, true)); }
});
$('event-next').addEventListener('click', () => {
  if (eventCursors[eventPageIndex + 1]) {
    eventPageIndex++; loadEventPage().catch(error => notice(error.message, true));
  }
});
$('event-search').addEventListener('keydown', event => {
  const id = event.currentTarget.value.trim().toLowerCase();
  if (event.key !== 'Enter' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return;
  event.preventDefault();
  openEvent(id);
});
window.addEventListener('hashchange', () => setView(location.hash.slice(1), false));

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  const login = Object.fromEntries(new FormData(event.target));
  try {
    const data = await api('/api/login', 'POST', login);
    event.target.reset();
    if (data.setupRequired) {
      initialAdminLogin = login;
      event.target.hidden = true;
      const setup = $('initial-admin-form');
      setup.hidden = false;
      setup.elements.newPassword.focus();
      return;
    }
    csrf = data.csrf;
    await boot();
  }
  catch (e) { $('login-error').textContent = e.message; }
});

function resetInitialAdminForm() {
  initialAdminLogin = null;
  $('initial-admin-form').reset();
  $('initial-admin-form').hidden = true;
  $('login-form').hidden = false;
}

$('initial-admin-back').addEventListener('click', async () => {
  resetInitialAdminForm();
  $('login-error').textContent = '';
  try { await boot(); }
  catch (e) { $('login-error').textContent = e.message; }
});

$('initial-admin-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const newPassword = form.elements.newPassword.value;
  $('login-error').textContent = '';
  if (!initialAdminLogin || newPassword !== form.elements.confirmPassword.value) {
    $('login-error').textContent = '请确认两次输入的密码一致。';
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = await api('/api/login', 'POST', { ...initialAdminLogin, newPassword });
    csrf = data.csrf;
    resetInitialAdminForm();
    await boot();
  } catch (e) { $('login-error').textContent = e.message; }
  finally { button.disabled = false; }
});

$('logout').addEventListener('click', async () => {
  await api('/api/logout', 'POST');
  $('login-form').reset();
  location.reload();
});
$('refresh').addEventListener('click', () => refresh().catch(e => notice(e.message, true)));
$('inspection-asset').addEventListener('change', () => refresh().catch(error => notice(error.message, true)));
$('inspection-run').addEventListener('click', async () => {
  const form = $('inspection-form');
  if (!form.elements.assetId.value || !form.elements.templateId.value) return notice('请先添加资产。', true);
  try {
    const { run } = await api('/api/inspections/run', 'POST', { assetId: form.elements.assetId.value,
      templateId: form.elements.templateId.value });
    notice(run.status === 'failed' ? run.error : '巡检已完成，结果已归档。', run.status === 'failed'); await refresh();
  } catch (error) { notice(error.message, true); }
});
$('inspection-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  try {
    await api('/api/inspection-schedules', 'PUT', { assetId: form.elements.assetId.value,
      templateId: form.elements.templateId.value, intervalMinutes: Number(form.elements.intervalMinutes.value),
      enabled: form.elements.enabled.checked });
    notice('巡检计划已保存。'); await refresh();
  } catch (error) { notice(error.message, true); }
});
$('cancel-edit').addEventListener('click', resetEdit);
$('silence-form').addEventListener('submit', async event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const minutes = Number(data.durationMinutes);
  const payload = { kind: data.kind, assetId: data.assetId || null, ruleId: data.ruleId || null,
    reason: data.reason.trim(), endsAt: new Date(Date.now() + minutes * 60000).toISOString() };
  try {
    await api('/api/silences', 'POST', payload);
    event.target.elements.reason.value = '';
    notice('时间窗已创建；下次采样将标记受抑制的告警。');
    await refresh();
  } catch (error) { notice(error.message, true); }
});
$('runtime').addEventListener('change', (event) => {
  const k8s = event.target.value === 'k8s';
  const linux = event.target.value === 'linux';
  const mysql = isMySQLFamily(event.target.value);
  const sqlserver = event.target.value === 'sqlserver';
  const oracle = event.target.value === 'oracle';
  const oceanbase = event.target.value === 'oceanbase';
  const tidb = event.target.value === 'tidb';
  const mongo = event.target.value === 'mongodb';
  const clickhouse = event.target.value === 'clickhouse';
  const doris = event.target.value === 'doris';
  const gbase = event.target.value === 'gbase';
  const dm8 = event.target.value === 'dm8';
  const kingbase = event.target.value === 'kingbase';
  const opengauss = event.target.value === 'opengauss';
  const nativeHA = dm8 || kingbase || mysql;
  const redis = event.target.value === 'redis';
  const etcd = event.target.value === 'etcd';
  const previous = event.target.dataset.previousRuntime;
  const previousEngine = databaseRuntimeGroup(previous);
  const nextEngine = databaseRuntimeGroup(event.target.value);
  event.target.dataset.previousRuntime = event.target.value;
  const form = $('asset-form');
  if (!editingAsset && previousEngine !== nextEngine) {
    const ports = {postgres:'5432', mysql:'3306', mariadb:'3306', greatsql:'3306', dm8:'5236', kingbase:'54321', opengauss:'5432', redis:'6379', etcd:'2379', sqlserver:'1433', oracle:'2484', oceanbase:'2881', tidb:'4000', mongodb:'27017', clickhouse:'8443', doris:'8030', gbase:'5258'};
    const names = {postgres:'postgres', mysql:'', mariadb:'', greatsql:'', dm8:'DAMENG', kingbase:'test', opengauss:'postgres', redis:'0', etcd:'etcd', sqlserver:'master', oracle:'', oceanbase:'oceanbase', tidb:'mysql', mongodb:'admin', clickhouse:'default', doris:'fe', gbase:''};
    if (form.elements.port.value === ports[previousEngine]) form.elements.port.value = ports[nextEngine];
    if (form.elements.database.value === names[previousEngine]) form.elements.database.value = names[nextEngine];
    if (previous === 'dm8') form.elements.sslMode.value = 'require';
  }
  form.elements.sslMode.closest('label').hidden = dm8 || sqlserver || oracle;
  if (dm8) form.elements.sslMode.value = 'disable';
  if (sqlserver || oracle) form.elements.sslMode.value = 'require';
  $('asset-database-label').textContent = oracle ? 'Oracle 服务名称' : etcd ? '监控对象' : redis ? '实例范围／Sentinel 组' : '数据库';
  $('asset-password-label').textContent = etcd ? '观测令牌（可选）' : '密码';
  $('asset-integrations').hidden = mysql || dm8 || kingbase || opengauss || redis || etcd || sqlserver || oracle || oceanbase || tidb || mongo || clickhouse || doris || gbase;
  for (const input of $('asset-integrations').querySelectorAll('input')) input.disabled = $('asset-integrations').hidden;
  $('asset-runtime-hint').textContent = mysql ? '数据库名称用于筛选 SQL 指纹。使用专用账号读取 Performance Schema。'
    : sqlserver ? '填写要观测的数据库，使用专用监控账号和 DbSphere 已信任的 TLS 证书。'
    : oracle ? '填写目标容器对应的 Oracle 服务名称和 TCPS 端口，使用专用监控账号。'
    : tidb ? '填写 TiDB SQL 入口。拓扑和事务等待需要 PROCESS 权限，组件指标读取 TiDB 配置的 Prometheus。'
    : mongo ? '填写 mongod 地址和认证数据库，通常为 admin。副本集观测使用 clusterMonitor 账号。'
    : clickhouse ? '填写 ClickHouse HTTP 服务和采集库名。HTTPS 通常为 8443，HTTP 通常为 8123。'
    : doris ? '数据库字段填写 fe 或 be，并填对应的指标端口。默认 FE 8030，BE 8040。'
    : gbase ? '填写 GBase 8a 协调节点 SQL 地址及实际数据库。此接入项待实库验收，请使用专用只读账号。'
    : oceanbase ? '使用 MySQL 模式业务租户的专用监控账号，用户名格式为 user@tenant，经过代理时可填写 user@tenant#cluster。'
    : dm8 ? '主机和端口须匹配达梦采集探针的授权目标。使用专用监控账号读取动态性能视图。'
    : kingbase ? '选择 PostgreSQL 兼容模式的金仓 V9。使用专用只读账号和实际数据库名称。'
    : opengauss ? '使用 openGauss 7.0 单实例的专用账号。会话与锁等待需要监控权限。'
    : redis ? '普通节点和 Cluster 填 0。Sentinel 填主节点组名，端口通常为 26379。'
    : etcd ? '填写成员观测端点。Kubernetes Context 可选，使用该 Context 的只读凭据读取 API Server 指标。'
    : 'Linux 主机指标需要 node_exporter。Kubernetes 采集使用只读 API 凭据。数据库建议使用专用只读监控账号。';
  $('k8s-fields').hidden = !k8s && !etcd && !nativeHA;
  $('asset-k8s-label').textContent = etcd || nativeHA ? 'Kubernetes Context（可选）' : 'K8S 集群';
  for (const child of $('k8s-fields').children) {
    child.hidden = nativeHA ? child.id === 'discover-k8s' || child.id === 'discovery-results'
      : !k8s && child.querySelector?.('[name=k8sCluster]') === null;
  }
  for (const field of document.querySelectorAll('.linux-field')) {
    field.hidden = !linux && !nativeHA && !opengauss && !redis && !etcd && !sqlserver && !oracle && !oceanbase && !tidb && !mongo && !clickhouse && !doris && !gbase;
    field.querySelector('input').disabled = field.hidden;
  }
  for (const field of $('k8s-fields').querySelectorAll('input')) field.disabled = !k8s && !nativeHA && (!etcd || field.name !== 'k8sCluster');
  $('asset-form').elements.k8sCluster.required = k8s;
  $('asset-form').elements.namespace.required = k8s;
});
$('discover-k8s').addEventListener('click', async () => {
  const form = $('asset-form');
  const cluster = form.elements.k8sCluster.value.trim();
  const namespace = form.elements.namespace.value.trim();
  const target = $('discovery-results');
  target.replaceChildren(cell('p', '正在查询 Kubernetes API…'));
  try {
    const { discovery } = await api(`/api/k8s/discover?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace)}`);
    target.replaceChildren();
    if (discovery.status !== 'ok') { target.append(cell('p', discovery.reason || discovery.errors?.pods || discovery.status, 'warning')); return; }
    const candidates = discovery.pods.filter(pod => pod.postgresLikely);
    target.append(cell('p', `发现 ${discovery.pods.length} 个 Pod，其中 ${candidates.length} 个可能运行 PostgreSQL。请核对后选择。`));
    for (const pod of candidates) {
      const button = cell('button', `${pod.name} · ${pod.workload?.kind || 'Pod'}/${pod.workload?.name || '未关联'} · ${pod.services.join('、') || '无 Service'}`, 'ghost');
      button.type = 'button';
      button.addEventListener('click', () => {
        form.elements.pod.value = pod.name;
        form.elements.workload.value = pod.workload?.name || '';
        form.elements.node.value = pod.node || '';
        notice(`已填入 ${pod.name} 的 K8S 映射；请填写从 DbSphere 可达的 PostgreSQL 地址和凭据。`);
      });
      target.append(button);
    }
    for (const [resource, error] of Object.entries(discovery.errors || {})) target.append(cell('p', `${resource} 未采集：${error}`, 'warning'));
    for (const resource of Object.keys(discovery.truncated || {})) target.append(cell('p', `${resource} 超过 100 项，发现结果不完整。`, 'warning'));
  } catch (error) { target.replaceChildren(cell('p', error.message, 'warning')); }
});
$('asset-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  if (editingAsset) delete data.organizationId;
  data.port = Number(data.port);
  data.tags = data.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
  data.poolerClear = data.poolerClear === 'on';
  data.patroniClear = data.patroniClear === 'on';
  $('asset-error').textContent = '';
  $('asset-submit').disabled = true;
  try {
    await api(editingAsset ? `/api/assets/${editingAsset}` : '/api/assets', editingAsset ? 'PATCH' : 'POST', data);
    resetEdit(); notice('资产已保存。点击“采集”验证连接。'); await refresh();
  }
  catch (e) { $('asset-error').textContent = e.message; }
  finally { $('asset-submit').disabled = false; }
});

$('platform-refresh').addEventListener('click', loadPlatformStatus);
$('organization-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api('/api/admin/organizations', 'POST', { name: form.elements.name.value.trim() });
    form.reset();
    await loadOrganizations();
  } catch (error) { notice(error.message, true); }
});

boot().catch(e => { $('login-panel').hidden = false; $('login-error').textContent = e.message; });
window.setTimeout(pollStorageAvailability, 5000);
setInterval(() => {
  if (csrf && !longTermStoreUnavailable && !workspaceData.pending && document.body.dataset.activeView !== 'grafana' &&
      (!nativeOverview || !['overview', 'live', 'wallboard', 'logs'].includes(document.body.dataset.activeView)))
    refresh().catch(() => {});
}, 30000);
