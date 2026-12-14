const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const load = (file) => require(path.join(process.env.DERMATOME_BUILD_DIR, file));
const formal = require('./formal-auth-fixtures.cjs');
const { syntheticPhoto } = require('./placement-fixtures.cjs');

const { annotationSession, sessionToken } = load('state/annotation-session.js');
const { placementSession } = load('packages/clinical/state/placement-session.js');
const { matchingSession } = load('packages/clinical/state/matching-session.js');
const { buildPatientSummary } = load('packages/clinical/utils/patient-summary.js');
const { lateralMetadata, LATERAL_METADATA_FALLBACK, resetLateralMetadataCache } = load('packages/clinical/data/lateral-metadata.js');
const { LATERAL_IDENTITY } = load('data/lateral-body.generated.js');
const { LATERAL_REGIONS } = load('packages/clinical/data/lateral-atlas.generated.js');
const { ATLAS_REGIONS } = load('packages/clinical/data/atlas.generated.js');
const { extractOppositeHeightBands } = load('utils/cross-view-reference.js');

const left = 'left_lateral_torso';
const right = 'right_lateral_torso';

function mockCandidate(view, label, side, ratio) {
  return {
    view,
    candidate_id: `${view}-${label}-${side}`,
    region_ids: [`${view}-${label}-${side}-r1`],
    partition_type: 'dermatome',
    label,
    display_name: label,
    side,
    intersection_area: 0.01,
    lesion_coverage_ratio: ratio,
  };
}

function mockViewCoverage(view, candidates) {
  return {
    view,
    lesion_ids: [`lesion-${view}`],
    annotation_area: 0.02,
    covered_area: 0.02,
    uncovered_area: 0,
    covered_ratio: 1,
    uncovered_ratio: 0,
    coverage_status: 'full',
    candidates,
  };
}

function mockSessionWithViews(views) {
  const map = {
    front: { completed: [], draft: null, selectedId: null, focusRegionId: null },
    back: { completed: [], draft: null, selectedId: null, focusRegionId: null },
    left_lateral_torso: { completed: [], draft: null, selectedId: null, focusRegionId: null },
    right_lateral_torso: { completed: [], draft: null, selectedId: null, focusRegionId: null },
  };
  for (const v of views) {
    map[v].completed.push({ id: `lesion-${v}`, view: v });
  }
  return { sessionId: 'summary-test', views: map };
}

test('patient-summary: single view, multi-view, and strict non-additive cross-plane percentages', () => {
  const singleSession = mockSessionWithViews(['front']);
  const singleResp = { views: [mockViewCoverage('front', [mockCandidate('front', 'T10', 'left', 0.42)])] };
  const single = buildPatientSummary(singleSession, singleResp, null);
  assert.equal(single.isMultiView, false);
  assert.equal(single.annotatedViews.length, 1);
  assert.equal(single.dermatomes.length, 1);
  assert.equal(single.dermatomes[0].fullName, '左侧 T10');
  assert.equal(single.dermatomes[0].maxCoverageRatio, 0.42);
  assert.equal(single.dermatomes[0].viewBreakdowns.length, 1);

  // Front + Left Lateral + Back: T10 hits all 3 views; T9 hits only front with higher single-view ratio
  const multiSession = mockSessionWithViews(['front', 'back', left]);
  const wholeResp = {
    views: [
      mockViewCoverage('front', [
        mockCandidate('front', 'T10', 'left', 0.42),
        mockCandidate('front', 'T9', 'left', 0.55),
      ]),
      mockViewCoverage('back', [
        mockCandidate('back', 'T10', 'left', 0.35),
        mockCandidate('back', 'T11', 'right', 0.25),
      ]),
    ],
  };
  const lateralResp = {
    views: [
      mockViewCoverage(left, [
        mockCandidate(left, 'T10', 'left', 0.38),
      ]),
    ],
  };

  const multi = buildPatientSummary(multiSession, wholeResp, lateralResp);
  assert.equal(multi.isMultiView, true);
  assert.equal(multi.viewsSummaryText, '正面 + 背面 + 左侧面');
  assert.equal(multi.dermatomes.length, 3);

  // Highest coverage leads: T9 (front only, 0.55) outranks the 3-view T10 (0.42).
  assert.deepEqual(multi.dermatomes.map((d) => d.fullName), ['左侧 T9', '左侧 T10', '右侧 T11']);
  const t10 = multi.dermatomes[1];
  assert.equal(t10.hitViewCount, 3);
  // Strictly non-additive: max is 0.42, NOT 0.42 + 0.35 + 0.38 = 1.15
  assert.equal(t10.maxCoverageRatio, 0.42);
  assert.deepEqual(
    t10.viewBreakdowns.map((b) => [b.view, b.coverageRatio]),
    [['front', 0.42], ['back', 0.35], [left, 0.38]],
  );
});

test('patient-summary: lateral high-coverage dermatomes lead and are never buried under small cross-view items', () => {
  const session = mockSessionWithViews(['front', left]);
  const front = mockViewCoverage('front', [
    mockCandidate('front', 'T10', 'left', 0.0528),
    mockCandidate('front', 'T11', 'left', 0.0304),
    mockCandidate('front', 'T12', 'left', 0.0126),
    mockCandidate('front', 'L1', 'left', 0.0107),
  ]);
  const lateral = mockViewCoverage(left, [
    mockCandidate(left, 'T9', 'left', 0.2134),
    mockCandidate(left, 'T8', 'left', 0.0663),
    // Same dermatomes as the front view: these merge into 2-view rows with tiny lateral ratios.
    mockCandidate(left, 'T10', 'left', 0.01),
    mockCandidate(left, 'T11', 'left', 0.01),
    mockCandidate(left, 'T12', 'left', 0.01),
    mockCandidate(left, 'L1', 'left', 0.01),
  ]);
  const summary = buildPatientSummary(session, { views: [front] }, { views: [lateral] });
  assert.deepEqual(
    summary.dermatomes.map((d) => [d.label, d.maxCoverageRatio]),
    [['T9', 0.2134], ['T8', 0.0663], ['T10', 0.0528], ['T11', 0.0304], ['T12', 0.0126], ['L1', 0.0107]],
  );
  assert.deepEqual(summary.dermatomes[0].viewBreakdowns.map((b) => b.view), [left]);
  assert.equal(summary.dermatomes[2].hitViewCount, 2);
  assert.equal(summary.viewsSummaryText, '正面 + 左侧面');
});

test('lateralMetadata falls back to bundled guides and body_y_mapping on 404 or network failure', async () => {
  resetLateralMetadataCache();
  const meta = await lateralMetadata(async () => {
    throw new Error('404 Not Found');
  });
  assert.equal(meta, LATERAL_METADATA_FALLBACK);
  assert.equal(meta.guides[left].length, 6);
  assert.equal(meta.guides[right].length, 6);
  assert.ok(meta.guides[left].some((g) => g.id === 'nipple_line' && g.style === 'landmark'));
  assert.ok(meta.guides[left].some((g) => g.id === 'umbilicus_level' && g.style === 'landmark'));
  assert.ok(meta.guides[left].some((g) => g.id === 'iliac_crest_waist' && g.style === 'landmark'));
  assert.ok(meta.body_y_mapping.scale > 0);
  assert.ok(Number.isFinite(meta.body_y_mapping.offset));
});

test('back <-> lateral height alignment projects cleanly using fallback body_y_mapping', () => {
  const session = {
    sessionId: 'back-lat-test',
    views: {
      front: { completed: [], draft: null },
      back: {
        completed: [{ id: 'b1', view: 'back', confirmedRevision: 1, ring: [{ x: 0.5, y: 0.32 }, { x: 0.55, y: 0.42 }, { x: 0.5, y: 0.32 }] }],
        draft: null,
      },
      left_lateral_torso: { completed: [], draft: null },
      right_lateral_torso: { completed: [], draft: null },
    },
  };
  const bands = extractOppositeHeightBands(session, left, 0, LATERAL_METADATA_FALLBACK.body_y_mapping);
  assert.equal(bands.length, 1);
  assert.equal(bands[0].sourceView, 'back');
  assert.ok(bands[0].minY > 0 && bands[0].maxY < 1 && bands[0].maxY > bands[0].minY);
});

function reply(req) {
  const side = req.identity.atlas_id === LATERAL_IDENTITY.atlas_id;
  const regions = side ? LATERAL_REGIONS : ATLAS_REGIONS;
  const coverage = (view, ids) => {
    const r = regions.find((region) => region.view === view);
    const regionIds = regions
      .filter((a) => a.view === view && a.partitionType === r.partitionType && a.labelId === r.labelId && a.side === r.side)
      .map((a) => a.id);
    return {
      view,
      lesion_ids: ids,
      annotation_area: 0.01,
      covered_area: 0.01,
      uncovered_area: 0,
      covered_ratio: 1,
      uncovered_ratio: 0,
      coverage_status: 'full',
      ...(side ? { common_canvas_area: 0.01 * LATERAL_METADATA_FALLBACK.surface_scale } : {}),
      candidates: [{
        view,
        candidate_id: r.id,
        region_ids: regionIds,
        partition_type: r.partitionType,
        label: r.labelId,
        display_name: r.displayName || r.labelId,
        side: r.side,
        intersection_area: 0.01,
        lesion_coverage_ratio: 1,
      }],
    };
  };
  const views = [...new Set(req.lesions.map((l) => l.view))];
  return {
    request_id: req.request_id,
    annotation_revision: req.annotation_revision,
    identity: req.identity,
    method: 'manual_annotation_reference_geometry',
    area_unit: 'normalized_template_area',
    source: {
      preview: true,
      medical_review_status: 'pending',
      attribution: 'Synthetic test',
      coverage_note: 'Synthetic test',
      ...(side ? {
        atlas_type: 'SCHEMATIC',
        review_status: 'NOT_MEDICALLY_VALIDATED',
        intended_use: 'INTERACTIVE_SIMULATION',
        source_type: 'ARTIFICIALLY_CONSTRUCTED',
        disclaimer: 'Synthetic test',
      } : {}),
    },
    warnings: [],
    lesions: req.lesions.map((l) => coverage(l.view, [l.id])),
    views: views.map((v) => coverage(v, req.lesions.filter((l) => l.view === v).map((l) => l.id))),
  };
}

function loadPage(t, name, opts = {}) {
  const original = { Page: global.Page, wx: global.wx, getCurrentPages: global.getCurrentPages };
  const requests = [];
  const redirects = [];
  const navigates = [];
  const backs = [];
  let definition;
  global.Page = (d) => { definition = d; };
  const file = `packages/clinical/pages/${name}/${name}.js`;
  delete require.cache[require.resolve(path.join(process.env.DERMATOME_BUILD_DIR, file))];
  load(file);
  global.getCurrentPages = () => opts.stack || [];
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getSystemInfoSync: () => ({ platform: 'devtools' }),
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 700 }),
    login: formal.login,
    nextTick: (fn) => queueMicrotask(fn),
    enableAlertBeforeUnload() {},
    disableAlertBeforeUnload() {},
    showToast() {},
    showActionSheet() { throw new Error('wx.showActionSheet should not be called in Plan A placement flow'); },
    showLoading() {},
    hideLoading() {},
    redirectTo: (o) => { redirects.push(o.url); o.success?.(); },
    navigateTo: (o) => { navigates.push(o.url); o.success?.(); },
    navigateBack: (o) => { backs.push(o.delta); o.success?.(); },
    request: formal.wrapRequest((o) => {
      requests.push(o);
      if (o.url.endsWith('/atlas/lateral-v2.1')) {
        o.success({ statusCode: 404, data: {} });
        return;
      }
      o.success({ statusCode: 200, data: reply(o.data) });
    }),
  };
  const p = {
    data: structuredClone(definition.data),
    setData(patch, cb) { Object.assign(this.data, patch); cb?.(); },
    createSelectorQuery: () => ({ select() { return this; }, fields() { return this; }, exec(cb) { cb([{ width: 370, height: 420 }]); } }),
    selectComponent: () => null,
  };
  for (const [k, v] of Object.entries(definition)) {
    if (typeof v === 'function') p[k] = v.bind(p);
  }
  t.after(() => {
    try { p.onUnload?.(); } catch {}
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete global[k]; else global[k] = v;
    }
  });
  return { p, requests, redirects, navigates, backs };
}

test('Plan A: saveCurrentAndSupplement saves without calculating and redirects; confirmAndCalculateAll calculates all views once', async (t) => {
  t.after(() => {
    placementSession.clear();
    annotationSession.reset();
    matchingSession.refresh();
  });

  // 1. Place front photo -> saveCurrentAndSupplement(left)
  const first = loadPage(t, 'placement');
  const srcFront = syntheticPhoto(100, true);
  Object.assign(srcFront, { session_id: 's-front', photo_id: 'p-front', result_id: 'r-front' });
  const d1 = placementSession.open(srcFront, 'front', null, () => true);
  assert.ok(d1.ok);
  assert.ok(placementSession.detachSource(d1.draft.id).ok);
  first.p.onLoad({ draftId: d1.draft.id });
  first.p.onOverlayReady({ detail: { key: first.p.data.interactionKey, revision: first.p.data.revision, viewport: first.p.data.viewport, ready: true } });

  // Inline supplement card lists the other 3 views directly (no ActionSheet)
  assert.equal(first.p.openSupplementPicker, undefined);
  assert.deepEqual(
    first.p.data.supplementOptions.map((o) => [o.view, o.buttonText, o.placed]),
    [[left, '左侧腰腹', false], [right, '右侧腰腹', false], ['back', '背面', false]],
  );

  // Tapping an inline view button directly saves current view silently and redirects
  await first.p.onTapSupplementView({ currentTarget: { dataset: { view: left } } });
  // Front saved to annotationSession
  assert.equal(annotationSession.snapshot().views.front.completed.length, 1);
  // Zero /evaluate requests triggered!
  assert.equal(first.requests.filter((r) => r.url.endsWith('/evaluate')).length, 0);
  // Used redirectTo (not navigateTo) to prevent 10-layer stack overflow
  assert.equal(first.navigates.length, 0);
  assert.equal(first.redirects.length, 1);
  assert.match(first.redirects[0], /\/ai-annotate\?view=left_lateral_torso&supplement=1$/);

  // 2. Place left lateral photo -> confirmAndCalculateAll()
  const second = loadPage(t, 'placement');
  const srcLeft = syntheticPhoto(100, true);
  Object.assign(srcLeft, { session_id: 's-left', photo_id: 'p-left', result_id: 'r-left' });
  const d2 = placementSession.open(srcLeft, left, null, () => true);
  assert.ok(d2.ok);
  assert.ok(placementSession.detachSource(d2.draft.id).ok);
  second.p.onLoad({ draftId: d2.draft.id });
  await new Promise((r) => setImmediate(r));
  // Even with 404 from /atlas/lateral-v2.1, fallback visual guides & height bands work!
  assert.equal(second.p.data.visualGuides.length, 6);
  assert.equal(second.p.data.referenceBands.length, 1);
  assert.equal(second.p.data.heightAdjustable, true);
  assert.equal(second.p.data.savedViewCount, 1);
  assert.equal(second.p.data.plannedViewCount, 2);
  assert.deepEqual(
    second.p.data.supplementOptions.map((o) => [o.view, o.buttonText, o.placed]),
    [['front', '正面 · 已放', true], ['back', '背面', false], [right, '右侧腰腹', false]],
  );
  second.p.onOverlayReady({ detail: { key: second.p.data.interactionKey, revision: second.p.data.revision, viewport: second.p.data.viewport, ready: true } });

  await second.p.confirmAndCalculateAll();
  const evalCalls = second.requests.filter((r) => r.url.endsWith('/evaluate'));
  // Unified calculation sends 2 parallel identity groups (front + left) ONCE
  assert.deepEqual(evalCalls.map((r) => r.data.lesions.map((l) => l.view)), [['front'], [left]]);
  assert.match(second.redirects.at(-1), /\/annotate\?sessionId=.*&result=1$/);
});

test('Plan A: ai-annotate mid-flow cancel / calculateSavedViews preserves saved views and routes to result', (t) => {
  t.after(() => {
    placementSession.clear();
    annotationSession.reset();
    matchingSession.refresh();
  });

  const opened = annotationSession.open('front', null);
  assert.ok(opened.ok);
  const s1 = annotationSession.dispatch(sessionToken(opened.session), { type: 'add', point: { x: 0.48, y: 0.30 } });
  const s2 = annotationSession.dispatch(sessionToken(s1.session), { type: 'add', point: { x: 0.52, y: 0.30 } });
  const s3 = annotationSession.dispatch(sessionToken(s2.session), { type: 'add', point: { x: 0.50, y: 0.33 } });
  const closed = annotationSession.dispatch(sessionToken(s3.session), { type: 'close' });
  assert.ok(closed.ok);

  const aiPage = loadPage(t, 'ai-annotate');
  aiPage.p.onLoad({ view: left, supplement: '1' });
  assert.equal(aiPage.p.data.savedViewCount, 1);
  assert.equal(aiPage.p.data.savedViewSummary, '已放置：正面');

  aiPage.p.calculateSavedViews();
  assert.equal(annotationSession.snapshot().views.front.completed.length, 1);
  assert.equal(annotationSession.snapshot().phase, 'review');
  assert.equal(aiPage.redirects.length, 1);
  assert.match(aiPage.redirects[0], /\/annotate\?sessionId=.*&result=1$/);
});
