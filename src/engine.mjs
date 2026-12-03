// 现场诊断与检修协调 —— 纯领域引擎（无 IO）。
//
// 设计原则（对应现场资料约定）：
// 1. packet.local 是设备启动段内的局部时标区间，clocks.delta 是相对班组时刻的偏移范围；
//    样本在班组时间轴上的保守包络为 [local[0]+delta[0], local[1]+delta[1]]。
// 2. mode 时段左闭右开；一个样本的时标包络若跨两种工况，工况只能判为 ambiguous，
//    必须说明未知段，不能把高值直接当成某一部件的连续磨损。
// 3. signals 的 minRpm/maxRpm/peakLimit 只用于“已确定带载且转速相容”的样本；
//    频带与负荷、部件才是归属依据。旧盒不报转速时不得套用限值。
// 4. stores.reserve 只是待匹配预留；stores.taken 是库房实物已领，绑定原设备，
//    不能重新拨给另一台。stops 是实际可停时段，检修可行性同时受证据与窗口约束。

export const MODE_LABEL = { unloaded: '空转', loaded: '带载' };

export const LEVEL_LABEL = {
  confirmed: '故障已确认',
  preliminary: '初步结论（见证范围有限）',
  normal: '合格/未见超限',
  unknown: '证据不足',
};

export const REASON_LABEL = {
  NO_CLOCK_RECORD: '缺少该采集盒的时标偏移记录',
  TIME_NOT_MAPPED: '局部时标无法映射到班组时间轴',
  MODE_CROSSING_BOUNDARY: '时标包络跨越空转/带载切换边界，工况未知',
  MODE_UNRESOLVED: '时标包络与任何工况时段都不交叠',
  BAND_NOT_APPROVED_FOR_COMPONENT: '该频带不属于本部件经班组认可的校验单元',
  MODE_NOT_TARGET_MODE: '工况已确定，但不是校验规则要求的工况',
  RPM_UNREPORTED_BY_OLD_BOX: '旧采集盒只报频带与本机计数，未报转速',
  RPM_OUTSIDE_CELL: '转速不在该校验单元的相容转速区间',
};

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const fmtSpan = span => (Array.isArray(span) ? `[${span[0]}, ${span[1]})` : String(span));
/** 转速等相容区间按规则 minRpm<=rpm<=maxRpm，是闭区间。 */
export const fmtClosed = span => (Array.isArray(span) ? `[${span[0]}, ${span[1]}]` : String(span));
export const fmtEnv = env =>
  env && Number.isFinite(env.lo) && Number.isFinite(env.hi) ? `[${env.lo}, ${env.hi}]` : '（时标缺失）';

/** 把设备局部时标区间 + 时钟偏移范围映射为班组时间轴上的保守包络。 */
export function envelopeFor(packet, clock) {
  const local = Array.isArray(packet?.local) && packet.local.length === 2 ? packet.local : null;
  if (!local) return { lo: null, hi: null, mapped: false, clockDevice: clock?.device ?? null, delta: null };
  if (!clock || !Array.isArray(clock.delta) || clock.delta.length !== 2) {
    return { lo: local[0], hi: local[1], mapped: false, clockDevice: null, delta: null };
  }
  const [d0, d1] = clock.delta;
  return {
    lo: local[0] + d0,
    hi: local[1] + d1,
    mapped: true,
    clockDevice: clock.device,
    delta: [d0, d1],
  };
}

/** 区间 [lo,hi] 与 [start,end) 的正长度交叠（左闭右开）。 */
export function overlapLength(lo, hi, start, end) {
  return Math.max(0, Math.min(hi, end) - Math.max(lo, start));
}

/**
 * 依据 mode 表判定样本工况。
 * 返回 status: confirmed（包络完整落在单一左闭右开时段内）| ambiguous（跨两种工况）| unknown。
 */
export function classifyMode(unit, envelope, modeRows) {
  const rows = (modeRows ?? []).filter(m => m.unit === unit && Array.isArray(m.time) && m.time.length === 2);
  const overlaps = rows
    .map(m => {
      const [start, end] = m.time;
      const overlapLo = Math.max(envelope.lo, start);
      const overlapHi = Math.min(envelope.hi, end);
      return {
        shift: m.shift,
        start,
        end,
        overlapLo,
        overlapHi,
        length: Math.max(0, overlapHi - overlapLo),
      };
    })
    .filter(o => o.length > 0);

  const contained = overlaps.find(o => envelope.lo >= o.start && envelope.hi <= o.end);
  if (overlaps.length === 1 && contained) {
    const o = overlaps[0];
    return {
      status: 'confirmed',
      mode: o.shift,
      overlaps,
      boundary: null,
      explanation: `时标包络 ${fmtEnv(envelope)} 完整落在 ${MODE_LABEL[o.shift]}时段 ${fmtSpan([o.start, o.end])} 内，工况确定为「${MODE_LABEL[o.shift]}」。`,
    };
  }
  if (overlaps.length >= 2) {
    const boundaries = [...new Set(overlaps.flatMap(o => [o.start, o.end]))].filter(
      b => envelope.lo < b && envelope.hi > b,
    );
    const boundary = boundaries[0] ?? null;
    const detail = overlaps
      .map(o => `${MODE_LABEL[o.shift]} ${fmtSpan([o.start, o.end])}（包络交叠 ${fmtSpan([o.overlapLo, o.overlapHi])}，长度 ${o.length}）`)
      .join('；');
    return {
      status: 'ambiguous',
      mode: null,
      overlaps,
      boundary,
      explanation: `时标包络 ${fmtEnv(envelope)} 同时覆盖两种工况：${detail}。样本${boundary != null ? `跨越切换边界 t=${boundary}` : '跨多个时段'}，按资料不能归属单一工况，未知段必须保留说明。`,
    };
  }
  return {
    status: 'unknown',
    mode: null,
    overlaps,
    boundary: null,
    explanation: `时标包络 ${fmtEnv(envelope)} 与该设备任何工况时段都没有正长度交叠，工况无法判定。`,
  };
}

function publicRule(rule) {
  return {
    component: rule.component,
    band: rule.band,
    mode: rule.mode,
    minRpm: rule.minRpm,
    maxRpm: rule.maxRpm,
    peakLimit: rule.peakLimit,
  };
}

/** 评估单个采样包：工况、转速/频带相容、限值是否适用、能否作为某部件的证据。 */
export function assessPacket(packet, input) {
  const clocks = input.clocks ?? [];
  const clock = clocks.find(c => c.device === packet.device) ?? null;
  const envelope = envelopeFor(packet, clock);
  let classification = classifyMode(packet.unit, envelope, input.mode);
  // 没有时钟偏移记录时，local 只是设备启动段内时标，不能直接放到班组时间轴上判工况。
  if (!envelope.mapped) {
    classification = {
      status: 'unknown',
      mode: null,
      overlaps: classification.overlaps,
      boundary: null,
      explanation: '缺少该采集盒相对班组时刻的时钟偏移记录，设备局部时标无法映射，工况不可判定。',
    };
  }
  const asset = (input.assets ?? []).find(a => a.id === packet.unit) ?? null;
  const component = asset?.component ?? null;
  const rpm = typeof packet.rpm === 'number' && Number.isFinite(packet.rpm) ? packet.rpm : null;
  const shaftPhase = packet.shaftPhase ?? packet.phase ?? null;

  // 归属依据 = 资产部件 + 合成频带 + 班组规则工况单元。
  const candidateRules = (input.signals ?? [])
    .filter(r => r.component === component && r.band === packet.band)
    .map(rule => {
      const modeMatched = classification.status === 'confirmed' && classification.mode === rule.mode;
      const rpmMatched = rpm !== null && rpm >= rule.minRpm && rpm <= rule.maxRpm;
      return { rule: publicRule(rule), modeMatched, rpmMatched, compatible: modeMatched && rpmMatched };
    });
  const compatible = candidateRules.find(c => c.compatible) ?? null;

  const reasonCodes = [];
  if (!clock) reasonCodes.push('NO_CLOCK_RECORD');
  if (!envelope.mapped) reasonCodes.push('TIME_NOT_MAPPED');
  if (classification.status === 'ambiguous') reasonCodes.push('MODE_CROSSING_BOUNDARY');
  if (classification.status === 'unknown') reasonCodes.push('MODE_UNRESOLVED');
  if (candidateRules.length === 0) {
    reasonCodes.push('BAND_NOT_APPROVED_FOR_COMPONENT');
  } else {
    if (classification.status === 'confirmed' && !candidateRules.some(c => c.modeMatched)) {
      reasonCodes.push('MODE_NOT_TARGET_MODE');
    }
    if (rpm === null) reasonCodes.push('RPM_UNREPORTED_BY_OLD_BOX');
    else if (!candidateRules.some(c => c.rpmMatched)) reasonCodes.push('RPM_OUTSIDE_CELL');
  }

  let verdict = 'inconclusive';
  let finding = null;
  let limitApplied = false;
  if (compatible) {
    limitApplied = true;
    const exceeded = packet.peak > compatible.rule.peakLimit;
    verdict = exceeded ? 'confirmed-over-limit' : 'compatible-within-limit';
    finding = {
      component: compatible.rule.component,
      band: packet.band,
      mode: compatible.rule.mode,
      peak: packet.peak,
      peakLimit: compatible.rule.peakLimit,
      exceeded,
      rpm,
      rpmRange: [compatible.rule.minRpm, compatible.rule.maxRpm],
      shaftPhase,
    };
  }

  // 高值线索：频带/部件对得上、峰值也高于班组限值，但适用条件（工况+转速）未满足。
  // 只能形成“初步怀疑”，并给出它在哪个见证段内可能成立。
  const highClue = !compatible && candidateRules.some(c => packet.peak > c.rule.peakLimit);
  let witnessScope = null;
  if (highClue) {
    const target = candidateRules.find(c => packet.peak > c.rule.peakLimit)?.rule;
    const overlap = classification.overlaps.find(o => o.shift === target?.mode);
    if (overlap) {
      witnessScope = {
        mode: target.mode,
        span: [overlap.overlapLo, overlap.overlapHi],
        length: overlap.length,
        statement: `该包的时标包络与「${MODE_LABEL[target.mode]}」时段的交叠为 ${fmtSpan([overlap.overlapLo, overlap.overlapHi])}；诊断只在这一见证范围内可能成立，交叠之外的工况未知。`,
      };
    }
  }

  const reasons = reasonCodes.map(code => ({ code, label: REASON_LABEL[code] ?? code }));

  let summary;
  if (verdict === 'confirmed-over-limit') {
    summary = `工况确定为${MODE_LABEL[finding.mode]}，转速 ${rpm} 落在相容区间 ${fmtClosed(finding.rpmRange)}，${finding.band} 分量峰值 ${packet.peak} > 班组限值 ${finding.peakLimit}：${finding.component} 部件超限，证据成立。`;
  } else if (verdict === 'compatible-within-limit') {
    summary = `工况/转速/频带均相容，峰值 ${packet.peak} 未超过限值 ${finding.peakLimit}：该样本合格。`;
  } else if (highClue) {
    summary = `峰值 ${packet.peak} 虽高于限值 ${candidateRules[0].rule.peakLimit}，但${reasons.map(r => r.label).join('；')}；不能按合格校验规则判定超限，仅构成有限见证范围内的初步线索。`;
  } else if (candidateRules.length === 0) {
    summary = `频带「${packet.band}」不属于部件 ${component ?? '?'} 经认可的校验单元，且${rpm === null ? '无转速' : `转速 ${rpm}`}；该读数应归属其他频带/工序，不能用作 ${component ?? '该部件'} 磨损证据。`;
  } else {
    summary = `样本不满足相容校验条件（${reasons.map(r => r.label).join('；')}），不能用于判定部件磨损。`;
  }

  return {
    packet: { ...packet },
    packetId: packet.id,
    device: packet.device,
    boot: packet.boot ?? null,
    unit: packet.unit,
    band: packet.band,
    peak: packet.peak,
    rpm,
    shaftPhase,
    clock: clock ? { device: clock.device, delta: [...clock.delta] } : null,
    envelope,
    classification,
    asset,
    component,
    candidateRules,
    compatible: Boolean(compatible),
    verdict,
    finding,
    limitApplied,
    highClue,
    witnessScope,
    reasonCodes,
    reasons,
    summary,
  };
}

/** 为部件生成“下次复测应在什么工况、用哪处分量”的目标单元。 */
function buildRetestTargets(unit, component, signals, assessments) {
  return (signals ?? [])
    .filter(r => r.component === component)
    .map(rule => {
      const coveredBy = assessments
        .filter(a => a.unit === unit && a.compatible && a.finding?.band === rule.band && a.finding?.mode === rule.mode)
        .map(a => a.packetId);
      return {
        component: rule.component,
        band: rule.band,
        mode: rule.mode,
        modeLabel: MODE_LABEL[rule.mode] ?? rule.mode,
        rpmRange: [rule.minRpm, rule.maxRpm],
        peakLimit: rule.peakLimit,
        channels: ['peak', 'rpm', 'shaftPhase'],
        coveredBy,
        status: coveredBy.length ? 'already-evidenced' : 'needed',
      };
    });
}

function buildGuidance(diagnosisLevel, targets) {
  const needed = targets.filter(t => t.status === 'needed');
  const primary = needed[0] ?? targets[0] ?? null;
  const nextInstruction = primary
    ? `下次复测须安排在「${primary.modeLabel}」工序内，转速保持 ${primary.rpmRange[0]}–${primary.rpmRange[1]}，采集 ${primary.band} 频带分量并同时记录转速与轴相位；采样时标包络须完全落在该工况时段内部、避开切换边界，使样本成为可与基线比较的相容样本。`
    : '当前部件没有定义认可的校验单元，请先由班组确认工况-转速-频带规则。';
  return {
    neededTargets: needed,
    shortIdleProbe: {
      premise: '现场只同意短时空转',
      canResolve: [
        '空转基线下各频带（含夹具频带）的特征与本机计数/时标核对',
        '排除仅在空转显现的候选（如夹具安装、对中类问题）',
      ],
      cannotResolve: [
        `带载相容单元（${primary ? `${primary.band} / ${primary.modeLabel} / 转速 ${primary.rpmRange[0]}–${primary.rpmRange[1]}` : '认可规则'}）下的轴承磨损是否超限`,
        '缺少转速与轴相位时，无法把峰值归属到具体轴/部件',
      ],
      nextInstruction,
    },
    nextInstruction,
  };
}

function diagnoseUnit(unit, assessments, input) {
  const items = assessments.filter(a => a.unit === unit);
  const asset = (input.assets ?? []).find(a => a.id === unit) ?? null;
  const confirmed = items.filter(a => a.verdict === 'confirmed-over-limit');
  const within = items.filter(a => a.verdict === 'compatible-within-limit');
  const clues = items.filter(a => a.highClue);
  const nonAttributable = items.filter(a => a.candidateRules.length === 0);
  const blocked = items.filter(a => a.verdict === 'inconclusive' && a.candidateRules.length > 0 && !a.highClue);

  let level = 'unknown';
  if (confirmed.length > 0) level = 'confirmed';
  else if (clues.length > 0) level = 'preliminary';
  else if (within.length > 0) level = 'normal';

  const component = asset?.component
    ?? confirmed[0]?.finding?.component
    ?? clues[0]?.component
    ?? null;

  const targets = buildRetestTargets(unit, component, input.signals ?? [], assessments);
  const guidance = buildGuidance(level, targets);

  const statement =
    level === 'confirmed'
      ? `设备 ${unit} 的 ${component} 部件在认可工况单元内取得超限证据（${confirmed.map(a => a.packetId).join('、')}），故障可确认，可进入备件与停机检修协调。`
      : level === 'preliminary'
        ? `设备 ${unit} 的 ${component} 仅有跨工况/缺转速的高值线索（${clues.map(a => a.packetId).join('、')}），诊断只在有限见证范围内成立；不得当作已确定停机，须按指导补测。`
        : level === 'normal'
          ? `设备 ${unit} 的 ${component} 已有相容合格样本，未见超限。`
          : `设备 ${unit} 的 ${component} 没有任何可归属的有效样本，需要从运行批次开始采集并按工况复测。`;

  return {
    unit,
    asset,
    component,
    boxGeneration: asset?.unit ?? null,
    level,
    levelLabel: LEVEL_LABEL[level],
    statement,
    confirmedFindings: confirmed.map(a => ({
      packetId: a.packetId,
      device: a.device,
      envelope: a.envelope,
      ...a.finding,
    })),
    withinLimit: within.map(a => ({ packetId: a.packetId, ...a.finding })),
    clues: clues.map(a => ({
      packetId: a.packetId,
      device: a.device,
      peak: a.peak,
      ruleLimit: a.candidateRules[0]?.rule.peakLimit ?? null,
      envelope: a.envelope,
      witnessScope: a.witnessScope,
      reasonCodes: a.reasonCodes,
      summary: a.summary,
    })),
    nonAttributable: nonAttributable.map(a => ({
      packetId: a.packetId,
      band: a.band,
      peak: a.peak,
      rpm: a.rpm,
      reasonCodes: a.reasonCodes,
      summary: a.summary,
    })),
    blockedSamples: blocked.map(a => ({ packetId: a.packetId, reasonCodes: a.reasonCodes, summary: a.summary })),
    retestTargets: targets,
    guidance,
  };
}

/** 可比较序列：只有同一设备、同一部件、同一工况-频带-转速单元的相容样本才能成链。 */
export function buildComparability(assessments) {
  const cells = new Map();
  for (const a of assessments) {
    if (!a.compatible || !a.finding) continue;
    const key = [a.unit, a.finding.component, a.finding.band, a.finding.mode, a.finding.rpmRange.join('-')].join('|');
    if (!cells.has(key)) {
      cells.set(key, { key, unit: a.unit, component: a.finding.component, band: a.finding.band, mode: a.finding.mode, rpmRange: a.finding.rpmRange, samples: [] });
    }
    cells.get(key).samples.push({ packetId: a.packetId, peak: a.peak, rpm: a.rpm, mappedLo: a.envelope.lo, mappedHi: a.envelope.hi });
  }
  const series = [...cells.values()].map(cell => ({
    ...cell,
    samples: cell.samples.sort((x, y) => x.mappedLo - y.mappedLo),
    comparable: cell.samples.length >= 2,
  }));

  // 明确列出“不能串联”的高值：不同设备/工况/频带的孤立峰值。
  const highs = assessments
    .filter(a => a.peak != null && (a.finding?.exceeded || a.highClue || a.peak >= 9))
    .map(a => ({
      packetId: a.packetId,
      unit: a.unit,
      band: a.band,
      peak: a.peak,
      condition: a.compatible
        ? `${a.finding.mode}/${a.finding.band}/rpm${a.rpm}`
        : a.classification.status === 'ambiguous'
          ? '跨工况未知'
          : `${a.classification.status}/${a.band}/rpm${a.rpm ?? '无'}`,
      usableAsWearSeries: a.compatible,
    }));

  const claimable = series.some(s => s.comparable);
  return {
    cells: series,
    isolatedHighs: highs,
    continuousWearClaimable: claimable,
    conclusion: claimable
      ? '存在同一工况分量下的多个相容样本，可建立磨损趋势。'
      : '现有高值分属不同设备、工况边界或频带/转速单元，没有同单元可比序列；不得用几个不相关高值冒充连续磨损。需要按复测目标补齐同一工况分量的样本。',
  };
}

/** 备件台账：reserve 待匹配、request 需求、taken 实物已领（带追溯）。 */
export function buildLedger(input) {
  const records = input.stores ?? [];
  const byId = new Map(records.map(r => [r.id, r]));
  const reserves = records.filter(r => r.kind === 'reserve').map(r => ({ ...r }));
  const requests = records.filter(r => r.kind === 'request').map(r => ({ ...r }));
  const takens = records.filter(r => r.kind === 'taken').map(t => ({ ...t }));
  const stops = input.stops ?? [];

  const traces = takens.map(t => {
    const part = byId.get(t.part) ?? null;
    const asset = (input.assets ?? []).find(a => a.id === t.unit) ?? null;
    const matchedStop = stops.find(s => s.unit === t.unit && Array.isArray(s.span) && t.at >= s.span[0] && t.at < s.span[1]) ?? null;
    const warnings = [];
    if (!part) warnings.push(`已领来件 ${t.id} 引用的备件记录 ${t.part} 不存在`);
    if (part && part.unit !== t.unit) warnings.push(`领取记录 ${t.id} 的设备 ${t.unit} 与预留件 ${t.part} 的归属设备 ${part.unit} 不一致`);
    if (!matchedStop) warnings.push(`领取时刻 t=${t.at} 不落在 ${t.unit} 任何已确认可停窗口内，班次无法回溯`);
    if (part?.window && !(t.at >= part.window[0] && t.at < part.window[1])) {
      warnings.push(`领取时刻 t=${t.at} 超出备件 ${t.part} 的预留窗口 ${fmtSpan(part.window)}`);
    }
    return {
      takenId: t.id,
      at: t.at,
      shift: matchedStop?.confirmedBy ?? null,
      stop: matchedStop ? { id: matchedStop.id, span: [...matchedStop.span], confirmedBy: matchedStop.confirmedBy } : null,
      chain: [
        { level: 'warehouse-issue', id: t.id, detail: `库房领取来件，at=${t.at}` },
        { level: 'part', id: t.part, detail: part ? `备件 ${part.component}，台账类型 ${part.kind}，窗口 ${fmtSpan(part.window ?? [])}` : '备件记录缺失' },
        { level: 'asset', id: t.unit, detail: asset ? `压机 ${asset.id} / 部件 ${asset.component} / 采集盒 ${asset.unit}` : '设备资料缺失' },
        { level: 'stop-shift', id: matchedStop?.id ?? null, detail: matchedStop ? `可停窗口 ${matchedStop.id} ${fmtSpan(matchedStop.span)}，确认班次 ${matchedStop.confirmedBy}` : '无匹配窗口/班次' },
      ],
      warnings,
      traceable: warnings.length === 0,
    };
  });

  const reserveState = reserves.map(r => {
    const issue = takens.find(t => t.part === r.id) ?? null;
    return {
      ...r,
      status: issue ? 'taken' : 'pending-match',
      takenBy: issue?.id ?? null,
      takenAt: issue?.at ?? null,
      lockedUnit: issue ? r.unit : null,
    };
  });

  return { records, byId, reserves: reserveState, requests, takens, traces };
}

/** 已领备件硬约束：任何 taken 引用的备件都不能改拨。 */
export function evaluateReallocation(snapshot, partId, toUnit) {
  const rec = snapshot.ledger.records.find(r => r.id === partId);
  if (!rec) {
    throw new DomainError('PART_NOT_FOUND', `备件记录 ${partId} 不存在，无法调拨`, { partId });
  }
  const taken = snapshot.ledger.takens.find(t => t.part === partId) ?? null;
  if (taken) {
    throw new DomainError(
      'PART_TAKEN_LOCKED',
      `备件 ${partId}（${rec.component}）已由库房凭来件 ${taken.id} 于 t=${taken.at} 实物领取并绑定设备 ${taken.unit}；已领取备件不能重新拨给 ${toUnit}。`,
      { partId, takenId: taken.id, fromUnit: rec.unit, toUnit, at: taken.at },
    );
  }
  if (rec.unit === toUnit) {
    return { ok: true, unchanged: true, partId, fromUnit: rec.unit, toUnit };
  }
  return { ok: true, unchanged: false, partId, fromUnit: rec.unit, toUnit, component: rec.component, kind: rec.kind };
}

/** 取设备当前诊断（不存在则抛错）。 */
export function diagnosisOf(snapshot, unit) {
  const d = snapshot.diagnoses.find(x => x.unit === unit);
  if (!d) throw new DomainError('UNIT_NOT_FOUND', `资料中没有设备 ${unit}`, { unit });
  return d;
}

/**
 * 运营视图：一次补测/协调之后，运营人员需要看到的三件事——
 * 哪个检修继续、哪个班仍可生产、未兑现的预留在哪里。
 * actions 是本服务已通过协议提交的指令台账（收讫只代表抵达终端）。
 */
export function buildOperationsView(input, ctx, actions = []) {
  const { diagnoses, ledger } = ctx;

  // 1) 继续中的检修：有实物领取 + 落在已确认窗口内的来件，形成不可打断的检修事实。
  const continuingRepairs = ledger.traces.map(trace => {
    const diag = diagnoses.find(d => d.unit === trace.chain[2]?.id) ?? null;
    return {
      unit: trace.chain[2]?.id ?? null,
      component: ledger.byId.get(trace.takenId ? ledger.takens.find(t => t.id === trace.takenId)?.part : null)?.component ?? null,
      takenId: trace.takenId,
      partId: ledger.takens.find(t => t.id === trace.takenId)?.part ?? null,
      at: trace.at,
      shift: trace.shift,
      stop: trace.stop,
      trace,
      diagnosisLevel: diag?.level ?? 'unknown',
      diagnosisLabel: diag?.levelLabel ?? '证据不足',
      diagnosisStatement: diag?.statement ?? null,
      executionState: trace.traceable ? 'material-issued-in-confirmed-window' : 'trace-gap',
      policy:
        diag?.level === 'confirmed'
          ? '诊断已确认，按窗口完成停机检修。'
          : '诊断仅为初步/见证范围结论；检修因实物已领、窗口已确认而继续，但不得在运营看板上标记为“已确定故障停机”。',
    };
  });

  // 2) 班次生产安排：以 stops 的 confirmedBy 归班；叠加已提交的改期/释放指令（待回执）。
  const reschedules = actions.filter(a => a.kind === 'stop-reschedule');
  const productionSchedule = (input.stops ?? []).map(stop => {
    const proposed = reschedules
      .filter(a => a.data?.stopId === stop.id)
      .map(a => ({ actionId: a.id, to: a.data.to, from: a.data.from ?? stop.span, confirmedBy: a.data.confirmedBy ?? stop.confirmedBy, status: 'submitted-awaiting-receipt' }));
    return {
      shift: stop.confirmedBy,
      unit: stop.unit,
      stopId: stop.id,
      span: [...stop.span],
      state: 'confirmed-stop',
      proposedReschedules: proposed,
      modeAround: (input.mode ?? []).filter(m => m.unit === stop.unit).map(m => ({ shift: m.shift, span: [...m.time] })),
    };
  });

  const shifts = [...new Set((input.stops ?? []).map(s => s.confirmedBy))];
  const shiftView = shifts.map(shift => {
    const rows = productionSchedule.filter(p => p.shift === shift);
    const deferred = rows.filter(r => r.proposedReschedules.length > 0);
    return {
      shift,
      stops: rows.map(r => ({ stopId: r.stopId, unit: r.unit, span: r.span, state: r.state, latestProposal: r.proposedReschedules.at(-1) ?? null })),
      productionOutlook: deferred.length
        ? `该班相关窗口已有改期/释放申请（待回执确认）；在回执到达前原确认窗口仍有效。若改期兑现，${deferred.map(r => `${r.unit} 的 ${r.stopId}`).join('、')} 对应的班次可继续生产。`
        : '该班按已确认窗口承担停机检修。',
    };
  });

  // 3) 未兑现预留/需求：request 全部未匹配；reserve 无 taken；服务新建的预留指令待库房回执。
  const unfulfilled = [];
  for (const req of ledger.requests) {
    const matched = ledger.reserves.find(r => r.component === req.component && r.unit === req.unit && r.status === 'pending-match') ?? null;
    unfulfilled.push({
      id: req.id,
      kind: 'request',
      component: req.component,
      unit: req.unit,
      window: [...req.window],
      status: matched ? 'matched-pending-issue' : 'open-unmatched',
      matchedReserve: matched?.id ?? null,
      note: matched ? `已匹配预留 ${matched.id}，尚未见领取来件` : '只有备件需求，没有任何可用预留或实物；当天唯一同部件备件若已被他机领取则不可调拨。',
    });
  }
  for (const r of ledger.reserves.filter(x => x.status === 'pending-match')) {
    unfulfilled.push({ id: r.id, kind: 'reserve', component: r.component, unit: r.unit, window: [...r.window], status: 'pending-match', matchedReserve: null, note: '待匹配预留，尚未见 taken 来件' });
  }
  for (const a of actions.filter(a => a.kind === 'reservation-create')) {
    unfulfilled.push({
      id: a.data.reservationId ?? a.id,
      kind: 'reserve-order',
      component: a.data.component,
      unit: a.data.unit,
      window: a.data.window ? [...a.data.window] : null,
      fulfills: a.data.fulfills ?? null,
      status: 'submitted-awaiting-warehouse-receipt',
      actionId: a.id,
      note: '本服务已通过设备消息协议提交预订指令；收讫仅代表终端抵达，需库房预留/领取来件才算兑现。',
    });
  }

  const fulfilledParts = ledger.reserves.filter(r => r.status === 'taken').map(r => ({
    partId: r.id,
    component: r.component,
    unit: r.unit,
    takenId: r.takenBy,
    takenAt: r.takenAt,
    traceable: ledger.traces.find(t => t.takenId === r.takenBy)?.traceable ?? false,
  }));

  const alerts = [];
  for (const d of diagnoses) {
    if (d.level === 'preliminary') {
      alerts.push({ code: 'PRELIMINARY_NOT_CONFIRMED', unit: d.unit, message: `${d.unit} 仅有初步结论（${d.clues.map(c => c.packetId).join('、') || '无'}），不能当成已确定停机；补测目标：${d.guidance.nextInstruction}` });
    }
    if (d.level === 'confirmed') {
      const blocked = unfulfilled.some(u => u.unit === d.unit && (u.status === 'open-unmatched' || u.kind === 'reserve-order'));
      if (blocked) alerts.push({ code: 'CONFIRMED_BUT_NO_PART', unit: d.unit, message: `${d.unit} 的 ${d.component} 故障已确认，但没有可领取的同部件备件；已领备件受锁定约束，只能新订并改期。` });
    }
  }
  for (const trace of ledger.traces) {
    for (const w of trace.warnings) alerts.push({ code: 'TRACE_GAP', unit: trace.chain[2]?.id ?? null, message: w });
  }

  return {
    generatedAt: actions.length ? actions[actions.length - 1].at : null,
    continuingRepairs,
    productionSchedule,
    shiftView,
    unfulfilled,
    fulfilledParts,
    alerts,
    actionCount: actions.length,
  };
}

/**
 * 依据当前快照给出值班员可实办的协调剧本（纯描述，不含 IO）。
 * 窗口建议取资料时间轴末端之后，保证“改到后面”可追溯。
 */
export function recommendActions(snapshot, input = snapshot.data) {
  const data = input;
  const plan = [];
  const horizonEnd = Math.max(
    0,
    ...(data.stops ?? []).flatMap(s => s.span ?? []),
    ...(data.mode ?? []).flatMap(m => m.time ?? []),
  );
  const laterWindow = [horizonEnd, horizonEnd + 12];

  for (const d of snapshot.diagnoses) {
    const needed = d.retestTargets.find(t => t.status === 'needed');
    if ((d.level === 'preliminary' || d.level === 'unknown') && needed) {
      plan.push({
        kind: 'retest-order',
        unit: d.unit,
        target: { mode: needed.mode, band: needed.band, component: needed.component, rpmRange: needed.rpmRange },
        reason: d.level === 'preliminary' ? '初步诊断只在见证范围内成立，需按工况补测' : '缺少可归属样本，从运行批次开始复测',
      });
    }
  }

  // 已有实物领取 + 确认窗口的检修：登记实际检修并保留初步诊断标记。
  for (const repair of snapshot.operations.continuingRepairs) {
    plan.push({
      kind: 'repair-record',
      unit: repair.unit,
      stopId: repair.stop?.id ?? null,
      partId: repair.partId,
      acknowledgeProvisional: repair.diagnosisLevel !== 'confirmed',
      reason: repair.diagnosisLevel === 'confirmed' ? '诊断确认且备件已领' : '备件已领、窗口已确认，检修继续；如实保留初步诊断状态',
    });
  }

  // 已确认故障但无可用实物的设备：新订备件 + 把原早窗口改到后面。
  for (const d of snapshot.diagnoses) {
    if (d.level !== 'confirmed') continue;
    const hasIssued = snapshot.operations.fulfilledParts.some(f => f.unit === d.unit);
    const pendingOrder = snapshot.operations.unfulfilled.some(u => u.unit === d.unit && u.kind === 'reserve-order');
    if (hasIssued || pendingOrder) continue;
    const request = snapshot.ledger.requests.find(r => r.unit === d.unit && r.component === d.component);
    const stop = (data.stops ?? []).find(s => s.unit === d.unit);
    plan.push({
      kind: 'reservation-create',
      unit: d.unit,
      component: d.component,
      fulfills: request?.id ?? null,
      window: laterWindow,
      reason: '故障证据明确但当天唯一合适备件已被他机领取锁定，需新订同部件',
    });
    if (stop) {
      plan.push({
        kind: 'stop-reschedule',
        unit: d.unit,
        stopId: stop.id,
        from: [...stop.span],
        to: laterWindow,
        confirmedBy: stop.confirmedBy,
        reason: '原可停窗口早于新备件到位；把第二台改到后面，释放原班生产',
      });
    }
  }

  // 守卫演示：尝试把已领备件改拨给确认故障但无件的另一台，必须被硬约束拦截。
  const takenPart = snapshot.ledger.takens[0]?.part ?? null;
  const needy = snapshot.diagnoses.find(d => d.level === 'confirmed' &&
    !snapshot.operations.fulfilledParts.some(f => f.unit === d.unit));
  if (takenPart && needy && snapshot.ledger.takens.find(t => t.part === takenPart).unit !== needy.unit) {
    plan.push({
      kind: 'guard-probe-reallocate',
      partId: takenPart,
      toUnit: needy.unit,
      expectCode: 'PART_TAKEN_LOCKED',
      reason: '验证已领取备件不可改拨',
    });
  }

  return { laterWindow, actions: plan };
}

/** 看板时间线：把工况段、采样包络（带判定状态）、停机窗口与改期提案放到同一时间轴。 */
export function buildTimeline(input, assessments, actions = []) {
  const proposals = actions
    .filter(a => a.kind === 'stop-reschedule')
    .map(a => ({
      actionId: a.id,
      stopId: a.data.stopId,
      unit: a.data.unit,
      from: Array.isArray(a.data.from) ? [...a.data.from] : null,
      to: Array.isArray(a.data.to) ? [...a.data.to] : null,
      confirmedBy: a.data.confirmedBy ?? null,
      status: a.status ?? 'submitted',
    }));

  const packetMarks = assessments.map(a => {
    let status = 'blocked';
    let statusLabel = '条件不足';
    if (a.verdict === 'confirmed-over-limit') { status = 'critical'; statusLabel = '超限确认'; }
    else if (a.verdict === 'compatible-within-limit') { status = 'good'; statusLabel = '相容合格'; }
    else if (a.highClue) { status = 'warning'; statusLabel = '跨工况线索'; }
    else if (a.candidateRules.length === 0) { status = 'muted'; statusLabel = '频带不予归属'; }
    return {
      id: a.packetId,
      unit: a.unit,
      device: a.device,
      band: a.band,
      peak: a.peak,
      rpm: a.rpm,
      lo: a.envelope.lo,
      hi: a.envelope.hi,
      mapped: a.envelope.mapped,
      modeStatus: a.classification.status,
      mode: a.classification.mode,
      boundary: a.classification.boundary,
      status,
      statusLabel,
      summary: a.summary,
      witnessSpan: a.witnessScope?.span ?? null,
    };
  });

  const ends = [
    ...(input.mode ?? []).flatMap(m => m.time ?? []),
    ...(input.stops ?? []).flatMap(s => s.span ?? []),
    ...packetMarks.flatMap(m => [m.lo, m.hi]),
    ...(input.stores ?? []).flatMap(s => s.window ?? []),
    ...proposals.flatMap(p => p.to ?? []),
  ].filter(Number.isFinite);
  const max = ends.length ? Math.max(...ends) : 0;
  const domainMax = Math.max(12, Math.ceil(max / 6) * 6);

  return {
    min: 0,
    max: domainMax,
    modeRows: (input.mode ?? []).map(m => ({ unit: m.unit, shift: m.shift, start: m.time[0], end: m.time[1] })),
    stops: (input.stops ?? []).map(s => ({ id: s.id, unit: s.unit, start: s.span[0], end: s.span[1], confirmedBy: s.confirmedBy })),
    packetMarks,
    proposals,
    receipts: (input.receipts ?? []).map(r => ({ ...r })),
  };
}

/** 引擎总入口：把现场资料加工成完整快照。 */
export function analyze(input, actions = []) {
  const assessments = (input.packets ?? []).map(p => assessPacket(p, input));
  const unitIds = [...new Set([
    ...(input.assets ?? []).map(a => a.id),
    ...(input.packets ?? []).map(p => p.unit),
  ])];
  const diagnoses = unitIds.map(u => diagnoseUnit(u, assessments, input));
  const comparability = buildComparability(assessments);
  const ledger = buildLedger(input);
  const visits = (input.visits ?? []).map(v => ({
    ...v,
    linkedPackets: assessments
      .filter(a => a.unit === v.unit && a.classification.status === 'confirmed' &&
        (v.mode == null || a.classification.mode === v.mode) && a.band === 'bearing')
      .map(a => a.packetId),
    receipts: (input.receipts ?? []).filter(r => r.visit === v.id),
  }));
  const operations = buildOperationsView(input, { diagnoses, ledger, visits, comparability }, actions);
  const timeline = buildTimeline(input, assessments, actions);
  const snapshot = {
    schema: 'press-field-service/v1',
    timeline,
    assessments,
    diagnoses,
    comparability,
    ledger,
    visits,
    operations,
    counts: {
      assets: (input.assets ?? []).length,
      packets: (input.packets ?? []).length,
      clocks: (input.clocks ?? []).length,
      modeRows: (input.mode ?? []).length,
      signals: (input.signals ?? []).length,
      stores: (input.stores ?? []).length,
      visits: (input.visits ?? []).length,
      stops: (input.stops ?? []).length,
      receipts: (input.receipts ?? []).length,
    },
  };
  snapshot.recommendations = recommendActions(snapshot, input);
  return snapshot;
}
