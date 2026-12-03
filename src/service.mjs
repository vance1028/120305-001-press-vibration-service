// 现场诊断与检修协调服务（编排层）。
// - 通过仓库设备消息协议读取全部现场数据流（游标分页，不把游标当业务时间）。
// - 诊断与约束全部由 src/engine.mjs 纯函数推导。
// - 所有对外协调动作都以 op=submit 真实指令发送给站点，并要求原 id 的 receipt；
//   receipt 只证明消息抵达终端，业务结果以后续来件（packets/receipts/stores 等流）为准。
// - 硬约束在发送前拦截：已领备件不可改拨、初步结论不能登记为确定停机、无件不能办检修。

import { randomUUID } from 'node:crypto';
import {
  DomainError,
  analyze,
  diagnosisOf,
  evaluateReallocation,
} from './engine.mjs';

const READ_STREAMS = ['assets', 'packets', 'clocks', 'mode', 'signals', 'stores', 'visits', 'stops'];
const OPTIONAL_STREAMS = ['receipts'];

export class FieldService {
  constructor(client, options = {}) {
    this.client = client;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => `cmd-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`);
    /** 已提交指令台账（含 receipt）。 */
    this.actions = [];
    /** 被领域约束拦截的动作尝试（未发送任何指令）。 */
    this.blocked = [];
    this.data = null;
    this.snapshot = null;
  }

  /** 从协议站点全量刷新资料并重新推导快照。 */
  async refresh() {
    const data = {};
    for (const stream of READ_STREAMS) {
      data[stream] = await this.client.readAll(stream);
    }
    for (const stream of OPTIONAL_STREAMS) {
      try {
        data[stream] = await this.client.readAll(stream);
      } catch (error) {
        // 旧资料/替身可能没有回执流：按空处理，不影响主流程。
        if (error?.code === 'STATION_ERROR' || error?.code === 'BAD_READ_REQUEST') {
          data[stream] = [];
        } else {
          throw error;
        }
      }
    }
    this.data = data;
    this.snapshot = analyze(data, this.actions);
    return this.snapshot;
  }

  /** 发送一条协调指令并登记台账；返回动作记录。 */
  async submitCommand(kind, payload = {}, options = {}) {
    if (!this.snapshot) throw new DomainError('NOT_READY', '尚未刷新现场资料，不能下发指令');
    const id = options.id ?? this.idFactory();
    // kind 是指令类型，必须最后写入，防止载荷中的同名字段（如台账 kind）覆盖。
    const data = { ...payload, kind, issuedAt: this.now().toISOString() };
    const receipt = await this.client.submit({ id, data });
    if (!receipt || receipt.kind !== 'receipt' || receipt.id !== id) {
      throw new DomainError('RECEIPT_MISMATCH', `终端回执异常：期望 ${id}`, { receipt });
    }
    const record = {
      id,
      kind,
      at: this.now().toISOString(),
      data,
      command: { id, data },
      receipt,
      status: 'receipted-at-terminal',
    };
    this.actions.push(record);
    // 指令台账变化后重算运营视图（建议项也随动作收敛）。
    this.snapshot = analyze(this.data, this.actions);
    return record;
  }

  #recordBlocked(kind, payload, error) {
    const entry = {
      at: this.now().toISOString(),
      kind,
      payload,
      code: error.code ?? 'BLOCKED',
      message: error.message,
      details: error.details ?? {},
    };
    this.blocked.push(entry);
    return entry;
  }

  /** 办理按工况复测：把“下次在哪种工况、用哪处分量”写成真实复测指令。 */
  async orderRetest(input = {}) {
    const unit = input.unit;
    const diag = diagnosisOf(this.snapshot, unit);
    const target =
      diag.retestTargets.find(
        t => (input.mode == null || t.mode === input.mode) && (input.band == null || t.band === input.band),
      ) ?? diag.retestTargets[0];
    if (!target) {
      throw new DomainError('NO_RETEST_TARGET', `设备 ${unit} 没有班组认可的工况-频带校验单元，无法生成复测目标`);
    }
    const mode = input.mode ?? target.mode;
    const band = input.band ?? target.band;
    const rpmRange = input.rpmRange ?? target.rpmRange;
    const record = await this.submitCommand('retest-order', {
      unit,
      component: target.component,
      visitKind: 'retest',
      tech: input.tech ?? 'onsite',
      target: {
        mode,
        modeLabel: target.modeLabel,
        band,
        component: target.component,
        rpmRange,
        channels: input.channels ?? ['peak', 'rpm', 'shaftPhase'],
        requireContainedInMode: true,
        avoidBoundary: true,
      },
      guidance: diag.guidance.nextInstruction,
      shortIdleProbe: input.shortIdleOnly === true ? diag.guidance.shortIdleProbe : null,
      diagnosisLevel: diag.level,
      evidencePacketIds: diag.clues.map(c => c.packetId).concat(diag.confirmedFindings.map(f => f.packetId)),
      reason: input.reason ?? (diag.level === 'preliminary' ? '现有诊断只在有限见证范围内成立，需按目标工况补测' : '按认可工况单元安排复测'),
    });
    return { action: record, target, diagnosis: diag.level };
  }

  /** 预订备件（reservation-create）。需求可关联 stores 中的 request id。 */
  async createReservation(input = {}) {
    const { component, unit, window, fulfills = null, qty = 1 } = input;
    if (!component || !unit || !Array.isArray(window) || window.length !== 2) {
      throw new DomainError('BAD_RESERVATION', '预订备件需要 component、unit 与 [start,end] 窗口');
    }
    const reservationId = input.reservationId ?? `rsv-${unit}-${component}-${this.actions.length + 1}`;
    const record = await this.submitCommand('reservation-create', {
      reservationId,
      component,
      unit,
      window: [...window],
      qty,
      fulfills,
      note: input.note ?? '协调服务提交的备件预留申请，待库房 reserve/taken 来件兑现',
    });
    return { action: record, reservationId };
  }

  /** 申请/改期可停窗口（stop-reschedule），班次仍以 stop.confirmedBy 为准。 */
  async rescheduleStop(input = {}) {
    const { unit, stopId, to, from = null, confirmedBy = null, reason = null } = input;
    const stop = this.data.stops.find(s => s.id === stopId);
    if (!stop) throw new DomainError('STOP_NOT_FOUND', `可停窗口 ${stopId} 不存在`, { stopId });
    if (stop.unit !== unit) throw new DomainError('STOP_UNIT_MISMATCH', `窗口 ${stopId} 属于 ${stop.unit}，与申请设备 ${unit} 不一致`);
    if (!Array.isArray(to) || to.length !== 2) throw new DomainError('BAD_WINDOW', '改期需要目标窗口 [start,end]');
    const record = await this.submitCommand('stop-reschedule', {
      stopId,
      unit,
      from: [...(from ?? stop.span)],
      to: [...to],
      confirmedBy: confirmedBy ?? stop.confirmedBy,
      reason: reason ?? '按备件到位与诊断证据调整停机窗口',
    });
    return { action: record };
  }

  /**
   * 办理实际停机检修登记（repair-record）。
   * - 必须有匹配的已确认窗口与备件记录；
   * - 诊断为 unknown 时拒绝；preliminary 时必须显式 acknowledgeProvisional，
   *   指令中如实携带 diagnosisConfirmed=false，绝不能把初步结论报成确定停机。
   */
  async registerRepair(input = {}) {
    const { unit, stopId, partId, acknowledgeProvisional = false } = input;
    const diag = diagnosisOf(this.snapshot, unit);
    const stop = this.data.stops.find(s => s.id === stopId);
    if (!stop || stop.unit !== unit) {
      throw new DomainError('STOP_NOT_FOUND', `设备 ${unit} 没有匹配的已确认可停窗口 ${stopId ?? ''}`.trim(), { stopId, unit });
    }
    const part = this.data.stores.find(s => s.id === partId);
    if (!part) throw new DomainError('PART_NOT_FOUND', `备件记录 ${partId} 不存在`, { partId });
    const issued = this.data.stores.find(t => t.kind === 'taken' && t.part === partId && t.unit === unit) ?? null;
    const trace = this.snapshot.ledger.traces.find(t => t.takenId === issued?.id) ?? null;

    if (diag.level === 'unknown') {
      const error = new DomainError('DIAGNOSIS_NOT_ACTIONABLE', `设备 ${unit} 尚无任何可归属诊断证据，不能办理停机检修`);
      this.#recordBlocked('repair-record', input, error);
      throw error;
    }
    const provisional = diag.level !== 'confirmed';
    if (provisional && !acknowledgeProvisional) {
      const error = new DomainError(
        'PROVISIONAL_ACK_REQUIRED',
        `设备 ${unit} 的诊断仅为「${diag.levelLabel}」；如班组确要按已领备件继续检修，必须显式确认 acknowledgeProvisional=true，且记录将标注 diagnosisConfirmed=false。`,
        { unit, level: diag.level },
      );
      this.#recordBlocked('repair-record', input, error);
      throw error;
    }
    if (!issued) {
      const error = new DomainError(
        'MATERIAL_NOT_ISSUED',
        `备件 ${partId} 尚无库房 taken 来件绑定 ${unit}；只能先预订/等待领取，不能登记实际停机检修。`,
        { partId, unit },
      );
      this.#recordBlocked('repair-record', input, error);
      throw error;
    }
    if (trace && !trace.traceable) {
      const error = new DomainError('TRACE_GAP', `来件追溯链不完整：${trace.warnings.join('；')}`, { warnings: trace.warnings });
      this.#recordBlocked('repair-record', input, error);
      throw error;
    }

    const record = await this.submitCommand('repair-record', {
      unit,
      component: part.component,
      stopId: stop.id,
      span: [...stop.span],
      shift: stop.confirmedBy,
      partId: part.id,
      partKind: part.kind,
      takenId: issued.id,
      takenAt: issued.at,
      traceChain: trace?.chain ?? [],
      diagnosisLevel: diag.level,
      diagnosisConfirmed: !provisional,
      provisionalAck: provisional && acknowledgeProvisional,
      statement: diag.statement,
    });
    return { action: record, diagnosisLevel: diag.level, trace };
  }

  /**
   * 调整备件调拨。硬约束：被 taken 来件引用的实物已绑定原设备，一律拒绝（不发指令）。
   * 未领取的 reserve 在数据层面允许改拨，并发出 part-reassign 真实指令留痕。
   */
  async reallocatePart(input = {}) {
    const { partId, toUnit } = input;
    let check;
    try {
      check = evaluateReallocation(this.snapshot, partId, toUnit);
    } catch (error) {
      this.#recordBlocked('part-reassign', input, error);
      throw error;
    }
    if (check.unchanged) return { unchanged: true, check };
    const record = await this.submitCommand('part-reassign', {
      partId,
      component: check.component,
      fromUnit: check.fromUnit,
      toUnit,
      partKind: check.kind,
      note: '值班员调整备件匹配；不得影响已凭 taken 来件领取并拆机的检修',
    });
    return { action: record, check };
  }

  /** 一键执行引擎推荐剧本（CLI demo / 场景脚本使用）；守卫探针的拦截会被记录并返回。 */
  async runPlaybook({ includeGuardProbe = true } = {}) {
    if (!this.snapshot) await this.refresh();
    const results = [];
    for (const step of this.snapshot.recommendations.actions) {
      try {
        switch (step.kind) {
          case 'retest-order':
            results.push({ step, outcome: await this.orderRetest({ unit: step.unit, mode: step.target.mode, band: step.target.band, rpmRange: step.target.rpmRange, reason: step.reason }) });
            break;
          case 'repair-record':
            results.push({ step, outcome: await this.registerRepair({ unit: step.unit, stopId: step.stopId, partId: step.partId, acknowledgeProvisional: step.acknowledgeProvisional }) });
            break;
          case 'reservation-create':
            results.push({ step, outcome: await this.createReservation({ component: step.component, unit: step.unit, window: step.window, fulfills: step.fulfills, note: step.reason }) });
            break;
          case 'stop-reschedule':
            results.push({ step, outcome: await this.rescheduleStop({ unit: step.unit, stopId: step.stopId, to: step.to, from: step.from, confirmedBy: step.confirmedBy, reason: step.reason }) });
            break;
          case 'guard-probe-reallocate':
            if (!includeGuardProbe) { results.push({ step, skipped: true }); break; }
            try {
              const outcome = await this.reallocatePart({ partId: step.partId, toUnit: step.toUnit });
              results.push({ step, outcome, unexpected: true });
            } catch (error) {
              results.push({ step, blocked: { code: error.code, message: error.message } });
            }
            break;
          default:
            results.push({ step, skipped: true, reason: 'unknown-step' });
        }
      } catch (error) {
        results.push({ step, error: { code: error.code ?? 'ERROR', message: error.message } });
      }
    }
    this.snapshot = analyze(this.data, this.actions);
    return { results, snapshot: this.snapshot, blocked: this.blocked };
  }
}
