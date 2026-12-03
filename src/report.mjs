// 终端中文报告渲染：把引擎快照渲染为可直接阅读/留档的纯文本（Markdown 风格）。

import { MODE_LABEL, fmtSpan, fmtClosed } from './engine.mjs';

const line = (s = '') => s;

function bar(title) {
  return `\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`;
}

export function renderReport(snapshot, { actions = null, blocked = null } = {}) {
  const out = [];
  out.push(line('# 出口压机工况诊断与停产检修协调报告'));
  out.push(line(`资料口径：Node 现场协调服务 · 合成数据 · 项目只协调维护，不控制压机`));
  out.push(line(`快照计数：设备 ${snapshot.counts.assets} / 采样 ${snapshot.counts.packets} / 时钟 ${snapshot.counts.clocks} / 工况段 ${snapshot.counts.modeRows} / 校验规则 ${snapshot.counts.signals} / 台账 ${snapshot.counts.stores} / 到访 ${snapshot.counts.visits} / 窗口 ${snapshot.counts.stops} / 回执 ${snapshot.counts.receipts}`));

  out.push(bar('一、采样时标映射与工况归属（含时钟误差区间）'));
  for (const a of snapshot.assessments) {
    const env = a.envelope.mapped ? `[${a.envelope.lo}, ${a.envelope.hi}]（${a.clock?.device ?? a.device} δ=${JSON.stringify(a.clock?.delta)}）` : '未映射';
    const modeText = a.classification.status === 'confirmed'
      ? `确定「${MODE_LABEL[a.classification.mode]}」`
      : a.classification.status === 'ambiguous'
        ? `跨工况未知（边界 t=${a.classification.boundary ?? '?'}）`
        : '无法判定';
    out.push(line(`\n● ${a.packetId}  设备 ${a.device}（启动段 ${a.boot ?? '-'}）→ 压机 ${a.unit} · 频带 ${a.band} · 峰值 ${a.peak}${a.rpm != null ? ` · 转速 ${a.rpm}` : ' · 无转速（旧盒）'}${a.shaftPhase != null ? ` · 轴相位 ${a.shaftPhase}` : ''}`));
    out.push(line(`  班组时标包络：${env}`));
    out.push(line(`  工况判定：${modeText}`));
    out.push(line(`  结论：${a.summary}`));
    if (a.witnessScope) {
      out.push(line(`  见证范围：仅 ${MODE_LABEL[a.witnessScope.mode]} 交叠段 ${fmtSpan(a.witnessScope.span)}（长度 ${a.witnessScope.length}）可能成立；其余未知，不得外推。`));
    }
  }

  out.push(bar('二、设备诊断与下次复测要求'));
  for (const d of snapshot.diagnoses) {
    out.push(line(`\n■ 压机 ${d.unit}（部件 ${d.component}，采集盒代际 ${d.boxGeneration ?? '?'}）→ ${d.levelLabel}`));
    out.push(line(`  ${d.statement}`));
    if (d.confirmedFindings.length) {
      for (const f of d.confirmedFindings) {
        out.push(line(`  [确认证据] ${f.packetId}：${f.band}/${MODE_LABEL[f.mode]}，rpm=${f.rpm} ∈ ${fmtClosed(f.rpmRange)}，峰值 ${f.peak} > 限值 ${f.peakLimit}`));
      }
    }
    for (const c of d.clues) {
      out.push(line(`  [初步线索] ${c.packetId}：峰值 ${c.peak} vs 限值 ${c.ruleLimit}；原因 ${c.reasonCodes.join(',')}`));
      if (c.witnessScope) out.push(line(`    有限见证范围：${fmtSpan(c.witnessScope.span)}（${MODE_LABEL[c.witnessScope.mode]}）`));
    }
    for (const n of d.nonAttributable) {
      out.push(line(`  [不予归属] ${n.packetId}：${n.band} 频带、峰值 ${n.peak}${n.rpm != null ? `、rpm=${n.rpm}` : ''} —— ${n.summary}`));
    }
    out.push(line(`  下次复测指令要点：${d.guidance.nextInstruction}`));
    out.push(line(`  若现场只同意短时空转：可排除 ${d.guidance.shortIdleProbe.canResolve.join('；')}；不能完成 ${d.guidance.shortIdleProbe.cannotResolve.join('；')}。`));
  }

  out.push(bar('三、可比性与磨损序列'));
  out.push(line(snapshot.comparability.conclusion));
  for (const cell of snapshot.comparability.cells) {
    out.push(line(`  可比单元 ${cell.unit} | ${cell.component} | ${cell.band} | ${MODE_LABEL[cell.mode]} | rpm ${cell.rpmRange.join('-')}：样本 ${cell.samples.map(s => `${s.packetId}(peak=${s.peak})`).join(', ') || '无'}`));
  }

  out.push(bar('四、备件台账与来件追溯'));
  for (const r of snapshot.ledger.reserves) {
    out.push(line(`  预留 ${r.id}：${r.component} → ${r.unit}，窗口 ${fmtSpan(r.window)}，状态 ${r.status}${r.takenBy ? `，已被来件 ${r.takenBy} 领取（t=${r.takenAt}，实物锁定）` : '（待匹配）'}`));
  }
  for (const r of snapshot.ledger.requests) {
    out.push(line(`  需求 ${r.id}：${r.component} → ${r.unit}，窗口 ${fmtSpan(r.window)}（kind=request，不是预留）`));
  }
  for (const t of snapshot.ledger.traces) {
    out.push(line(`\n  来件 ${t.takenId}（领取时刻 t=${t.at}）追溯链：`));
    for (const c of t.chain) out.push(line(`    - [${c.level}] ${c.id ?? '-'}：${c.detail}`));
    out.push(line(`  回溯班次：${t.shift ?? '未知'}；追溯${t.traceable ? '完整' : `存在缺口：${t.warnings.join('；')}`}`));
  }

  out.push(bar('五、运营视图（补测改变诊断后应看到什么）'));
  const ops = snapshot.operations;
  out.push(line('\n[A] 将继续的检修（实物已领 + 窗口已确认，不因诊断调整而中断）：'));
  for (const r of ops.continuingRepairs) {
    out.push(line(`  • ${r.unit} / ${r.component}：窗口 ${r.stop ? `${r.stop.id} ${fmtSpan(r.stop.span)}（${r.shift}）` : '无'}；备件 ${r.partId}（来件 ${r.takenId}，t=${r.at}）；诊断级别=${r.diagnosisLevel}（${r.diagnosisLabel}）`));
    out.push(line(`    政策：${r.policy}`));
  }
  out.push(line('\n[B] 班次与生产：'));
  for (const s of ops.shiftView) {
    out.push(line(`  • ${s.shift}：${s.stops.map(st => `${st.stopId}@${st.unit} ${fmtSpan(st.span)}${st.latestProposal ? ` → 申请改至 ${fmtSpan(st.latestProposal.to)}（${st.latestProposal.status}）` : ''}`).join('；') || '无窗口'}`));
    out.push(line(`    ${s.productionOutlook}`));
  }
  out.push(line('\n[C] 未兑现的预留/需求在哪里：'));
  for (const u of ops.unfulfilled) {
    out.push(line(`  • ${u.id}（${u.kind}）：${u.component} → ${u.unit}${u.window ? ` 窗口 ${fmtSpan(u.window)}` : ''} —— ${u.status}；${u.note}`));
  }
  out.push(line('\n[D] 约束告警：'));
  for (const a of ops.alerts) out.push(line(`  ! [${a.code}${a.unit ? ` / ${a.unit}` : ''}] ${a.message}`));

  if (actions && actions.length) {
    out.push(bar('六、已通过设备消息协议提交的新指令（receipt 仅代表抵达终端）'));
    for (const a of actions) {
      out.push(line(`  ✓ ${a.id}  kind=${a.kind}  at=${a.at}  receipt=${a.receipt?.kind ?? '?'}(${a.receipt?.id ?? a.id})`));
    }
  }
  if (blocked && blocked.length) {
    out.push(bar('七、被硬约束拦截的动作（未发送指令）'));
    for (const b of blocked) out.push(line(`  ✗ ${b.kind} ${JSON.stringify(b.payload)} → [${b.code}] ${b.message}`));
  }

  out.push(line('\n说明：站点 receipt 只证明消息抵达本地终端；复测结果与库房兑现以对应来件（新 packets / receipts / stores.taken）为准。'));
  return out.join('\n');
}

/** 精简 JSON 摘要（CLI --json 用）。 */
export function renderJsonSummary(snapshot) {
  return {
    schema: snapshot.schema,
    diagnoses: snapshot.diagnoses.map(d => ({
      unit: d.unit,
      component: d.component,
      level: d.level,
      statement: d.statement,
      requiredChecks: d.guidance.nextInstruction,
    })),
    operations: snapshot.operations,
    recommendations: snapshot.recommendations.actions.map(a => ({ kind: a.kind, unit: a.unit ?? null })),
  };
}
