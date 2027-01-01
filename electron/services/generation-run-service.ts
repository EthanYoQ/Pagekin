import { isDeepStrictEqual } from 'node:util';
import { ignoreFailureSync } from '../../src/shared/ignore-failure';
import { isTerminalProviderFailure, safeTransportError, type GenerationTransportDiagnostics } from '../../src/shared/generation-contract';
import { GenerationRunRepository, type OpenGenerationRunRequest, type RunBinding, type GenerationExecutionReceipt, type GenerationUsageReceipt } from '../repositories/generation-run-repository';
import type { ProviderUsagePolicy } from '../../src/shared/generation-contract';
export type { OpenGenerationRunRequest, RunBinding, DurableGenerationRun, GenerationExecutionReceipt, GenerationBudgetReceipt } from '../repositories/generation-run-repository';
export interface VisibleGenerationEvent {
    kind: 'delta' | 'cumulative';
    text: string;
    eventId?: string;
}
export interface GenerationProviderUsage {
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    reasoningTokens: number | null;
    accounting: 'included-in-completion' | 'separately-billed' | 'unknown';
    totalIncludesReasoning: boolean;
    trusted: boolean;
}
export interface GenerationDispatchResult {
    usage: GenerationProviderUsage | null;
    finishReason: string | null;
}
export interface GenerationUnsavedTail {
    attemptId: string;
    artifactId: string;
    durableRevision: number;
    text: string;
    failureCode: 'GENERATION_STORAGE_FAILED';
}
export interface ExecuteGenerationRequest {
    runId: string;
    invocationNonce: string;
    requestHash: string;
    providerRequest: unknown;
    reservedTokens: number;
    requestedOutputTokens: number;
    inputUpperBoundTokens: number;
    reasoningUpperBoundTokens: number;
    usagePolicy: ProviderUsagePolicy;
    purpose?: string;
    budgetDecision?: import('../../src/services/generation/task-budget-planner').TaskBudgetDecision;
    replayTask?: import('../../src/services/generation/generation-harness').GenerationTask;
    reconciliationInjected?: boolean;
    compatibilityRetryOf?: string;
    trackPreAnswerTime?: boolean;
    reasoning?: import('../../src/shared/reasoning-types').ProviderReasoningDirective | null;
    preDispatchFailureCode?: string;
}
export const REASONING_REJECTED = 'GENERATION_REASONING_REJECTED';
export const GENERATION_STOPPED = new DOMException('GENERATION_STOPPED', 'AbortError');
export const GENERATION_TIMED_OUT = new DOMException('ROOT_BUDGET_EXHAUSTED', 'AbortError');
export interface GenerationAttemptSettledEvent {
    attemptId: string;
    runId: string;
    providerRequest: unknown;
    startedAt: number;
    endedAt: number;
    usage: GenerationProviderUsage | null;
    finishReason: string | null;
    failureCode?: string;
    diagnostics?: GenerationTransportDiagnostics;
}
export interface GenerationRunServiceDependencies {
    repository: GenerationRunRepository;
    dispatch: (request: unknown, options: {
        signal: AbortSignal;
        onVisible: (event: VisibleGenerationEvent) => void;
        onReasoningUsage?: () => void;
        onReasoning?: (text: string) => void;
        onFinalStart?: (offset: number) => void;
        onDiagnostics?: (diagnostics: GenerationTransportDiagnostics) => void;
        onUsage?: (usage: GenerationProviderUsage) => void;
    }) => Promise<GenerationDispatchResult>;
    onReasoning?: (event: { runId: string; rootActionId: string; attemptId: string; text: string }) => void;
    onSnapshot?: (event: {
        attemptId: string;
        visibleText: string;
        durableText: string;
        durableRevision: number;
        storageFailed: boolean;
        diagnostics?: GenerationTransportDiagnostics;
    }) => void;
    onAttemptSettled?: (event: GenerationAttemptSettledEvent) => void;
    validateRecovery?: (previous: RunBinding, next: RunBinding) => Promise<boolean>;
}
export function settleProviderUsage(usage: GenerationProviderUsage | null, policy: ProviderUsagePolicy): GenerationUsageReceipt {
    const conservative: GenerationUsageReceipt = { policy, trusted: false };
    if (!usage?.trusted)
        return conservative;
    const { promptTokens: p, completionTokens: c, reasoningTokens: r, totalTokens: t } = usage;
    if (p === null || c === null || !Number.isSafeInteger(p) || !Number.isSafeInteger(c) || p < 0 || c < 0
        || r !== null && (!Number.isSafeInteger(r) || r < 0) || t !== null && (!Number.isSafeInteger(t) || t < 0))
        return conservative;
    if (policy.reasoning === 'unknown') {
        if (t === null || !Number.isSafeInteger(p + c)
            || !(t === p + c && (r === null || r <= c) || r !== null && t === p + c + r)) return conservative;
        return { policy, trusted: true, inputTokens: p, completionTokens: c,
            ...(r !== null ? { reasoningTokens: r } : {}), actualTokens: t };
    }
    if (usage.accounting === 'unknown' || usage.accounting !== policy.reasoning)
        return conservative;
    if (usage.accounting === 'included-in-completion' && r !== null && r > c)
        return conservative;
    if (usage.accounting === 'separately-billed' && r === null)
        return conservative;
    const actual = p + c + (usage.accounting === 'separately-billed' ? r! : 0);
    const expectedTotal = p + c + (usage.accounting === 'separately-billed' && usage.totalIncludesReasoning ? r! : 0);
    if (t !== null && t !== expectedTotal || !Number.isSafeInteger(actual))
        return conservative;
    return { policy, trusted: true, inputTokens: p, completionTokens: c, ...(r !== null ? { reasoningTokens: r } : {}), actualTokens: actual };
}
export function createGenerationRunService(deps: GenerationRunServiceDependencies) {
    const waiting = new Map<AbortController, string>();
    const controllers = new Map<string, {
        controller: AbortController;
        rootId: string;
        flush: () => void;
        recordPreAnswerTime: () => void;
        suspend: () => void;
    }>(), pending = new Map<string, Promise<GenerationExecutionReceipt>>();
    const failedRoots = new Set<string>();
    const unsavedTails = new Map<string, GenerationUnsavedTail>();
    const execute = async (request: ExecuteGenerationRequest): Promise<GenerationExecutionReceipt> => {
        const requestHash = request.requestHash;
        if (!/^[a-f0-9]{64}$/u.test(requestHash))
            throw new Error('GENERATION_REQUEST_HASH_INVALID');
        const key = JSON.stringify([request.runId, request.invocationNonce]);
        const existing = deps.repository.findInvocation(request.runId, request.invocationNonce, requestHash);
        if (existing && !request.compatibilityRetryOf)
            return pending.get(key) ?? existing;
        if (pending.has(key))
            return pending.get(key)!;
        const operation = (async () => {
            const run = deps.repository.get(request.runId);
            if (failedRoots.has(run.rootActionId))
                throw new Error('GENERATION_STORAGE_FAILED');
            const { usagePolicy: policy } = request;
            if (typeof policy.canBoundTotalLiability !== 'boolean' || !policy.estimatorVersion || !Number.isSafeInteger(policy.safetyMarginTokens) || policy.safetyMarginTokens < 0
                || ![request.inputUpperBoundTokens, request.reasoningUpperBoundTokens].every(v => Number.isSafeInteger(v) && v >= 0)
                || request.reservedTokens < request.inputUpperBoundTokens + request.requestedOutputTokens + request.reasoningUpperBoundTokens + policy.safetyMarginTokens)
                throw new Error('GENERATION_RESERVATION_INVALID');
            let receipt: GenerationExecutionReceipt;
            try {
                receipt = deps.repository.reserve(request.runId, request.invocationNonce, requestHash, request.reservedTokens, request.requestedOutputTokens, policy, request.purpose, request.replayTask, request.budgetDecision, request.reconciliationInjected, request.reasoning, request.compatibilityRetryOf);
            }
            catch (error) {
                if (!/BUDGET|RESERVATION|EPOCH|DISPATCH|INVOCATION|CANCELLED/.test(error instanceof Error ? error.message : '')) {
                    failedRoots.add(run.rootActionId);
                    ignoreFailureSync(`Failed to block root ${run.rootActionId} after reservation failure, retaining in-memory fence`, () =>
                        deps.repository.block(run.rootActionId, 'GENERATION_STORAGE_FAILED'));
                }
                throw error;
            }
            if (receipt.attempt.status !== 'reserved')
                return receipt;
            if (request.preDispatchFailureCode) {
                try {
                    return deps.repository.failBeforeDispatch(receipt.attempt.attemptId, request.preDispatchFailureCode);
                }
                catch {
                    failedRoots.add(run.rootActionId);
                    ignoreFailureSync(`Failed to block root ${run.rootActionId} after pre-dispatch failure settlement, retaining in-memory fence`, () =>
                        deps.repository.block(run.rootActionId, 'GENERATION_STORAGE_FAILED'));
                    return { ...receipt, failureCode: 'GENERATION_STORAGE_FAILED' };
                }
            }
            const attemptId = receipt.attempt.attemptId, controller = new AbortController();
            let text = receipt.artifact!.text, durable = text, revision = receipt.artifact!.revision, storageFailed = false, streamFailed = false, terminal = false, suspended = false;
            let finalStart = receipt.artifact!.finalStart;
            let diagnostics: GenerationTransportDiagnostics | undefined;
            let diagnosticsAt = performance.now();
            let dispatched = false;
            let dispatchStartedAt = 0;
            let dispatchUsage: GenerationProviderUsage | null = null;
            let attemptSettledReported = false;
            const reportAttemptSettled = (outcome: { finishReason: string | null; failureCode?: string }) => {
                if (!dispatched || attemptSettledReported) return;
                attemptSettledReported = true;
                ignoreFailureSync(`Failed to notify attempt settled listener for run ${run.runId}`, () =>
                    deps.onAttemptSettled?.({
                        attemptId,
                        runId: run.runId,
                        providerRequest: request.providerRequest,
                        startedAt: dispatchStartedAt,
                        endedAt: Date.now(),
                        usage: dispatchUsage,
                        finishReason: outcome.finishReason,
                        ...(outcome.failureCode ? { failureCode: outcome.failureCode } : {}),
                        ...(diagnostics ? { diagnostics } : {}),
                    }));
            };
            const events = new Map<string, string>();
            const notify = () => ignoreFailureSync(`Failed to notify snapshot listener for run ${run.runId}`, () =>
                deps.onSnapshot?.({ attemptId, visibleText: text, durableText: durable, durableRevision: revision, storageFailed, diagnostics }));
            const saveSnapshot = (next: string) => {
                const artifact = deps.repository.snapshot(attemptId, revision, next, finalStart);
                revision = artifact.revision;
                durable = artifact.text;
            };
            const flush = () => {
                if (storageFailed || text === durable)
                    return;
                try { saveSnapshot(text); }
                catch {
                    storageFailed = true;
                    unsavedTails.set(attemptId, Object.freeze({ attemptId, artifactId: receipt.artifact!.artifactId,
                        durableRevision: revision, text: text.slice(durable.length), failureCode: 'GENERATION_STORAGE_FAILED' }));
                    failedRoots.add(run.rootActionId);
                    controller.abort();
                    ignoreFailureSync(`Failed to block root ${run.rootActionId} after snapshot failure, retaining unsaved tail`, () =>
                        deps.repository.block(run.rootActionId, 'GENERATION_STORAGE_FAILED'));
                }
                notify();
            };
            let preAnswerStarted: number | undefined;
            const recordPreAnswerTime = () => {
                if (preAnswerStarted === undefined) return;
                const elapsed = Math.max(0, Math.round(performance.now() - preAnswerStarted));
                preAnswerStarted = undefined;
                ignoreFailureSync('Failed to record import pre-answer duration', () =>
                    deps.repository.recordPreAnswer(attemptId, elapsed));
            };
            controllers.set(attemptId, { controller, rootId: run.rootActionId, flush, recordPreAnswerTime,
                suspend: () => {
                    receipt = deps.repository.receipt(attemptId);
                    suspended = true;
                    reportAttemptSettled({
                        finishReason: null,
                        failureCode: storageFailed ? 'GENERATION_STORAGE_FAILED' : 'GENERATION_PROJECT_CLOSED',
                    });
                    controller.abort();
                } });
            let timer: ReturnType<typeof setInterval> | undefined;
            let deadline: ReturnType<typeof setTimeout> | undefined;
            let removeAbortListener = () => { };
            let timedOut = false;
            let expireIfOverdue = () => false;
            try {
                try {
                    deps.repository.markDispatched(attemptId);
                }
                catch (error) {
                    storageFailed = true;
                    failedRoots.add(run.rootActionId);
                    ignoreFailureSync(`Failed to block root ${run.rootActionId} after dispatch storage failure, retaining in-memory fence`, () =>
                        deps.repository.block(run.rootActionId, 'GENERATION_STORAGE_FAILED'));
                    throw error;
                }
                timer = setInterval(flush, 1000);
                const { maxActiveElapsedMs } = receipt.budget.policy;
                const remaining = Math.max(0, maxActiveElapsedMs - deps.repository.budget(run.rootActionId).activeElapsedMs);
                let deadlineAt = performance.now() + remaining;
                expireIfOverdue = (): boolean => {
                    if (storageFailed || controller.signal.aborted) return true;
                    if (performance.now() < deadlineAt) return false;
                    timedOut = true;
                    try { deps.repository.block(run.rootActionId, 'ROOT_BUDGET_EXHAUSTED'); }
                    catch {
                        storageFailed = true;
                        failedRoots.add(run.rootActionId);
                    }
                    controller.abort(GENERATION_TIMED_OUT);
                    return true;
                };
                if (expireIfOverdue())
                    throw new Error('GENERATION_CANCELLED');
                const checkDeadline = () => {
                    if (expireIfOverdue()) return;
                    deadline = setTimeout(checkDeadline, Math.ceil(deadlineAt - performance.now()));
                };
                deadline = setTimeout(checkDeadline, remaining);
                const cancelled = new Promise<never>((_resolve, reject) => { const abort = () => reject(new Error('GENERATION_CANCELLED')); controller.signal.addEventListener('abort', abort, { once: true }); removeAbortListener = () => controller.signal.removeEventListener('abort', abort); });
                if (request.trackPreAnswerTime) preAnswerStarted = performance.now();
                dispatched = true;
                dispatchStartedAt = Date.now();
                const provider = deps.dispatch(request.providerRequest, { signal: controller.signal, onUsage: value => {
                        if (terminal || attemptSettledReported) return;
                        dispatchUsage = value;
                    }, onDiagnostics: value => {
                        if (terminal || storageFailed || expireIfOverdue()) return;
                        diagnostics = { ...value };
                        diagnosticsAt = performance.now();
                        notify();
                    }, onReasoning: chunk => {
                        if (terminal || storageFailed || expireIfOverdue() || !chunk) return;
                        if (chunk.trim()) deadlineAt = performance.now() + maxActiveElapsedMs;
                        ignoreFailureSync(`Failed to notify reasoning listener for run ${run.runId}`, () =>
                            deps.onReasoning?.({ runId: run.runId, rootActionId: run.rootActionId, attemptId, text: chunk }));
                    }, onFinalStart: offset => {
                        if (terminal || storageFailed || expireIfOverdue()) return;
                        finalStart ??= offset;
                    }, onVisible: event => {
                        if (terminal || storageFailed || expireIfOverdue())
                            return;
                        if (event.eventId) {
                            const prior = events.get(event.eventId), current = JSON.stringify(event);
                            if (prior) {
                                if (prior !== current) {
                                    streamFailed = true;
                                    controller.abort();
                                }
                                return;
                            }
                            events.set(event.eventId, current);
                        }
                        if (/<\/?think\b/iu.test(event.text)) {
                            streamFailed = true;
                            controller.abort();
                            return;
                        }
                        const next = event.kind === 'cumulative' ? event.text : text + event.text;
                        if (!next.startsWith(text) || /<\/?think\b/iu.test(next)) {
                            streamFailed = true;
                            controller.abort();
                            return;
                        }
                        if (next.slice(text.length).trim()) {
                            deadlineAt = performance.now() + maxActiveElapsedMs;
                            recordPreAnswerTime();
                        }
                        text = next;
                        notify();
                        if (Buffer.byteLength(text) - Buffer.byteLength(durable) >= 4096)
                            flush();
                    } });
                void provider.then(
                    resolved => {
                        if (!terminal && !attemptSettledReported && resolved.usage) dispatchUsage = resolved.usage;
                    },
                    () => undefined,
                );
                const result = await Promise.race([provider, cancelled]);
                if (result.usage) dispatchUsage = result.usage;
                removeAbortListener();
                expireIfOverdue();
                recordPreAnswerTime();
                if (controller.signal.aborted)
                    throw new Error('GENERATION_CANCELLED');
                const usage = streamFailed ? null : settleProviderUsage(result.usage, policy);
                flush();
                receipt = deps.repository.settle(attemptId, usage, storageFailed ? 'error' : result.finishReason, storageFailed ? 'GENERATION_STORAGE_FAILED' : undefined, diagnostics);
                reportAttemptSettled({
                    finishReason: storageFailed ? 'error' : result.finishReason,
                    ...(storageFailed ? { failureCode: 'GENERATION_STORAGE_FAILED' } : {}),
                });
            }
            catch (error) {
                removeAbortListener();
                expireIfOverdue();
                recordPreAnswerTime();
                if (diagnostics && !diagnostics.endReason) diagnostics = { ...diagnostics, ...safeTransportError(error),
                    elapsedMs: diagnostics.elapsedMs + Math.max(0, Math.round(performance.now() - diagnosticsAt)),
                    endReason: controller.signal.aborted ? 'cancelled' : 'failed' };
                flush();
                try {
                    if (suspended) {
                        const suspendedFailureCode = storageFailed ? 'GENERATION_STORAGE_FAILED' : 'GENERATION_PROJECT_CLOSED';
                        reportAttemptSettled({ finishReason: null, failureCode: suspendedFailureCode });
                        return { ...receipt, ...(storageFailed ? { unsavedTail: text.slice(durable.length) } : {}),
                            failureCode: suspendedFailureCode };
                    }
                    const current = deps.repository.receipt(attemptId);
                    if (current.attempt.status === 'dispatch-marked') {
                        const networkCode = diagnostics?.causeCode ?? diagnostics?.errorCode;
                        const networkName = diagnostics?.errorName;
                        const network = Boolean(networkCode && /^(UND_ERR_|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_STREAM_PREMATURE_CLOSE|PROXY_UNREACHABLE|PROXY_LOGIN_REQUIRED|CONNECTION_REDIRECTED|STREAM_INCOMPLETE|RESPONSE_BODY_MISSING)/.test(networkCode))
                            || Boolean(networkName && /^(TimeoutError|BodyTimeoutError|HeadersTimeoutError|ConnectTimeoutError|SocketError)$/.test(networkName))
                            || error instanceof Error && /^(NETWORK_ERROR|ECONNRESET|ETIMEDOUT|FETCH_FAILED)$/.test(error.message);
                        let known = 'GENERATION_PROVIDER_FAILED';
                        if (error instanceof Error && isTerminalProviderFailure(error.message)) known = error.message;
                        else if (!text.trim() && request.reasoning && error instanceof Error && error.message === REASONING_REJECTED) known = REASONING_REJECTED;
                        else if (network) known = 'NETWORK_ERROR';
                        const failureCode = storageFailed ? 'GENERATION_STORAGE_FAILED' : timedOut ? 'ROOT_BUDGET_EXHAUSTED'
                            : streamFailed ? 'GENERATION_STREAM_INVALID' : controller.signal.aborted ? 'GENERATION_CANCELLED' : known;
                        receipt = deps.repository.settle(attemptId, null, null, failureCode, diagnostics);
                    }
                    else
                        receipt = current;
                }
                catch {
                    storageFailed = true;
                    failedRoots.add(run.rootActionId);
                }
            }
            finally {
                terminal = true;
                if (timer)
                    clearInterval(timer);
                if (deadline)
                    clearTimeout(deadline);
                removeAbortListener();
                controllers.delete(attemptId);
            }
            if (storageFailed) {
                reportAttemptSettled({ finishReason: null, failureCode: 'GENERATION_STORAGE_FAILED' });
                return { ...receipt, unsavedTail: text.slice(durable.length), failureCode: 'GENERATION_STORAGE_FAILED' };
            }
            const finalReceipt = deps.repository.receipt(attemptId);
            if (controller.signal.aborted) {
                const abortedFailureCode = finalReceipt.failureCode ?? (timedOut ? 'ROOT_BUDGET_EXHAUSTED' : 'GENERATION_CANCELLED');
                reportAttemptSettled({ finishReason: null, failureCode: abortedFailureCode });
                return { ...finalReceipt, failureCode: abortedFailureCode };
            }
            reportAttemptSettled({
                finishReason: finalReceipt.failureCode ? null : (finalReceipt.result?.finishReason ?? null),
                ...(finalReceipt.failureCode ? { failureCode: finalReceipt.failureCode } : {}),
            });
            return finalReceipt;
        })();
        pending.set(key, operation);
        try {
            return await operation;
        }
        finally {
            pending.delete(key);
        }
    };
    const stopRoot = (rootId: string) => {
        for (const [controller, root] of waiting) if (root === rootId) controller.abort(GENERATION_STOPPED);
        for (const item of controllers.values()) if (item.rootId === rootId) {
            item.recordPreAnswerTime();
            item.controller.abort(GENERATION_STOPPED);
        }
    };
    return {
        async waitForReadiness<T>(rootId: string, wait: (signal: AbortSignal) => Promise<T>) {
            const controller = new AbortController();
            waiting.set(controller, rootId);
            try {
                const result = await wait(controller.signal);
                if (controller.signal.aborted) throw new Error('GENERATION_CANCELLED');
                return result;
            } finally { waiting.delete(controller); }
        },
        open: (request: OpenGenerationRunRequest) => deps.repository.open(request), execute,
        suspendForProjectClose: () => {
            for (const controller of waiting.keys()) controller.abort(GENERATION_STOPPED);
            for (const item of controllers.values()) { item.recordPreAnswerTime(); item.flush(); }
            let failure: unknown;
            try { deps.repository.recoverInterrupted(); } catch (error) { failure = error; }
            for (const item of controllers.values()) {
                try { item.suspend(); } catch (error) { failure ??= error; item.controller.abort(); }
            }
            if (unsavedTails.size) throw new Error('GENERATION_UNSAVED_TAIL_PRESENT');
            if (failure) throw failure;
        },
        readUnsavedTails: (): readonly GenerationUnsavedTail[] => Object.freeze([...unsavedTails.values()]),
        get: (runId: string) => deps.repository.get(runId),
        readAttempt: (attemptId: string) => deps.repository.receipt(attemptId),
        discardCandidate: (id: string) => {
            deps.repository.discardCandidate(id);
            for (const [attemptId, tail] of unsavedTails) if (tail.artifactId === id) unsavedTails.delete(attemptId);
        },
        pause: (rootId: string) => { deps.repository.pause(rootId); stopRoot(rootId); },
        cancel: (rootId: string) => { deps.repository.pause(rootId, true); stopRoot(rootId); },
        resume: async (runId: string, next: RunBinding) => { const old = deps.repository.get(runId); if (!isDeepStrictEqual(old.binding.fingerprint, next.fingerprint) || old.binding.contextSnapshotId !== next.contextSnapshotId || !isDeepStrictEqual(old.binding.sourceManifest, next.sourceManifest) || !deps.validateRecovery || !await deps.validateRecovery(old.binding, next))
            throw new Error('GENERATION_RECOVERY_UNAUTHORIZED'); deps.repository.resume(runId, next); return deps.repository.get(runId); },
        restart: (oldRootId: string, request: OpenGenerationRunRequest) => { deps.repository.pause(oldRootId, true); stopRoot(oldRootId); return deps.repository.open(request); },
        recoverInterrupted: () => deps.repository.recoverInterrupted(),
    };
}
