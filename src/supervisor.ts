import {
	CoreModelsHost,
	requireCatalogSelection,
	type ModelsHost,
	type Selection,
} from "./core-models";
import type { KnowledgeExtractor } from "@cybergarage/orbit";
import type { AcquireSources } from "./source-leases";
import {
	createDockerHostReader,
	HostAgentRun,
	type HostReader,
	type HostWriter,
} from "./host-agent";
import { NativeProjectCatalog } from "./native-catalog";
import {
	stopWorkspaceReadiness,
	type HostCommandProbe,
} from "./workspace-readiness";
import { inspectHostRestart } from "./host-restart-diagnostics";
import { HostCoreNames, acquireHostSources } from "./host-core";
import { ProjectKnowledge } from "./project-knowledge";
import { AppInitialization } from "./initialization-host";
import type { InitializationMode } from "./initialization";
import { initializationAvailability } from "./initialization";
import { AutoTitles, generateTitle } from "./auto-titles";
import {
	resolveSchedule,
	nextOccurrence,
	resumeOccurrence,
} from "./scheduling";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Store, text, identifier, assertAppProfileRoot } from "./store";
import {
	SessionWriterRetainedError,
	stopWorkerWorkspaceMutation,
	Worker,
	command,
	dockerPath,
	image,
	verifySessionWriterReleased,
} from "./worker";
import type { Health, Snapshot, Execution, DesktopSession } from "./types";
interface RunControl {
	session: DesktopSession;
	projectId: string;
	sessionId: string;
	requestId: string;
	execution?: Execution;
	rawStatus: string;
	terminal: boolean;
	finished: boolean;
	modelCancelled: boolean;
	independentFailure: boolean;
	cancellation?: { at: string; effective: boolean };
}
function displayedStatus(run: RunControl, settled = false) {
	if (
		!run.cancellation?.effective ||
		run.independentFailure ||
		run.rawStatus === "completed"
	)
		return run.rawStatus;
	if (run.rawStatus === "failed" && !run.modelCancelled) return "failed";
	if (run.terminal && !["failed", "cancelled"].includes(run.rawStatus))
		return run.rawStatus;
	return settled ? "cancelled" : "cancelling";
}
export class Supervisor {
	readonly store: Store;
	readonly titles: AutoTitles;
	readonly knowledge: ProjectKnowledge;
	readonly initialization: AppInitialization;
	private maintenance = false;
	private maintenanceError?: string;
	private maintenanceTask?: Promise<unknown>;
	private storageStopped = false;
	private workerFinished?: Promise<void>;
	worker?: Worker | HostAgentRun;
	private readonly models: ModelsHost;
	private readonly nativeCatalog?: NativeProjectCatalog;
	private admitted = false;
	private ticking = false;
	private currentRun?: RunControl;
	private admittingSessionId?: string;
	private epoch = 0;
	private closed = false;
	private recoveryBlocked = false;
	private recoveryBlockReason: Snapshot["recoveryBlockReason"];
	private hostRestartDiagnostic: Snapshot["hostRestartDiagnostic"];
	private reconciling?: Promise<void>;
	private saveQueue = Promise.resolve();
	private readonly modelSelectionVersions = new Map<string, number>();
	private readonly operations = new Set<Promise<unknown>>();
	constructor(
		root: string,
		private changed: (state: Snapshot) => void,
		private factory = (
			workspace: string,
			core: string,
			config: any,
			event: (e: any) => void,
		) =>
			new Worker(workspace, core, config, event, {
				request: (route, body, signal) =>
					this.models.request(
						workspace,
						{ provider: config.provider ?? "ollama", model: config.model },
						route,
						body,
						signal,
					),
			}),
		titleGenerator = generateTitle,
		knowledgeOptions: {
			acquire?: AcquireSources;
			extract?: KnowledgeExtractor;
		} = {},
		models?: ModelsHost,
		private readonly hostAgent = false,
		private readonly hostReader: HostReader = createDockerHostReader(),
		private readonly hostWriter?: HostWriter,
		private readonly hostCommandProbe?: HostCommandProbe,
	) {
		this.models = models ?? new CoreModelsHost(!this.hostAgent);
		this.nativeCatalog = this.hostAgent
			? new NativeProjectCatalog(root)
			: undefined;
		const metadata = this.nativeCatalog
			? new HostCoreNames(root, this.nativeCatalog)
			: undefined;
		this.store = new Store(root, metadata, this.hostAgent);
		this.knowledge = new ProjectKnowledge(
			this.store,
			() =>
				!this.admitted &&
				!this.closed &&
				!this.maintenance &&
				!this.recoveryBlocked &&
				!this.store.state.active,
			knowledgeOptions.acquire ??
				(this.hostAgent ? acquireHostSources : undefined),
			knowledgeOptions.extract,
			metadata,
		);
		this.initialization = new AppInitialization(this.store);
		this.titles = new AutoTitles(
			this.store,
			() =>
				!this.admitted &&
				!this.closed &&
				!this.maintenance &&
				!this.recoveryBlocked &&
				!this.store.state.active,
			() => this.publish(),
			titleGenerator,
		);
	}
	async init() {
		await assertAppProfileRoot(this.store.root);
		try {
			const marker = await this.initialization.readMarker();
			if (marker?.phase === "complete")
				await fs.unlink(this.initialization.marker);
			else if (marker) {
				this.maintenance = true;
				this.maintenanceError =
					marker.error ??
					"Initialization was stopped before completion. Review remaining targets while writers stay stopped.";
				await this.store.init(true);
				await this.store.close();
				await this.titles.close();
				await this.knowledge.close();
				this.storageStopped = true;
				this.store.state.maintenance = {
					error: this.maintenanceError,
					complete: false,
				};
				return;
			}
		} catch (error: any) {
			if (error.code !== "ENOENT") throw error;
		}
		await this.nativeCatalog?.prepare();
		await this.store.init();
		if (this.hostAgent)
			this.store.state.executionBackend = this.hostWriter
				? "host-files"
				: "host-readonly";
		else delete this.store.state.executionBackend;
		if (this.hostAgent && this.hostCommandProbe)
			this.store.state.executionReadinessProbe = true;
		else delete this.store.state.executionReadinessProbe;
		await this.reconcile();
		await this.knowledge.init();
		this.knowledge.kick();
	}
	async reconcile() {
		if (this.reconciling) return this.reconciling;
		this.reconciling = this.reconcileOnce().finally(() => {
			this.reconciling = undefined;
		});
		return this.reconciling;
	}
	async reconcileOnce() {
		const a = this.store.state.active;
		this.hostRestartDiagnostic = undefined;
		if (!a) return;
		this.recoveryBlocked = true;
		try {
			if (a.runtime === "host-v1") {
				if (!this.hostAgent || a.containerName)
					throw new Error("Saved host run belongs to another profile mode");
				if (a.workspaceReadiness) {
					if (!a.readerOwner)
						throw new Error("Saved Host Agent readiness identity is missing");
					await stopWorkspaceReadiness(a.readerOwner);
				}
				if (a.workspaceMutations === true) {
					if (!a.readerOwner)
						throw new Error("Saved Host Agent writer identity is missing");
					await stopWorkerWorkspaceMutation(a.readerOwner);
				}
				if (a.readerOwner)
					await stopWorkerWorkspaceMutation(a.readerOwner, true);
			} else {
				if (this.hostAgent || a.readerOwner)
					throw new Error("Host Agent cannot reconcile a legacy Agent writer");
				await command(dockerPath, ["info", "--format", "{{.ServerVersion}}"]);
			}
			if (a.containerName) {
				if (!/^orbit-app-[a-f0-9-]{36}$/.test(a.containerName))
					throw new Error("Invalid saved worker identity");
				if (a.workspaceMutations === true)
					await stopWorkerWorkspaceMutation(a.containerName);
				if (a.workspaceReads === true)
					await stopWorkerWorkspaceMutation(a.containerName, true);
				const containers = await command(dockerPath, [
					"ps",
					"-a",
					"--filter",
					`name=^/${a.containerName}$`,
					"--format",
					"{{.Names}}",
				]);
				if (containers.trim()) {
					const owner = await command(dockerPath, [
						"inspect",
						"--format",
						'{{index .Config.Labels "org.cybergarage.orbit-app.workspace"}}',
						a.containerName,
					]);
					if (
						owner.trim() !==
						this.store.location(a.projectId, a.sessionId).workspace
					)
						throw new Error("Worker ownership mismatch");
					await command(dockerPath, ["rm", "-f", a.containerName]);
				}
			}
			await verifySessionWriterReleased(
				this.store.location(a.projectId, a.sessionId).core,
				a.sessionId,
			);
			this.store.session(a.projectId, a.sessionId).status = "interrupted";
			if (this.store.state.active === a) delete this.store.state.active;
			this.recoveryBlocked = false;
			this.recoveryBlockReason = undefined;
			await this.publish();
		} catch (error) {
			this.blockRecovery(
				this.store.session(a.projectId, a.sessionId),
				error,
				a.runtime === "host-v1" && Boolean(a.readerOwner),
			);
			if (this.recoveryBlockReason === "host-writer-retained")
				this.hostRestartDiagnostic = await inspectHostRestart(
					a,
					this.store.location(a.projectId, a.sessionId),
					{
						validateWorkspace: () =>
							this.store.executionWorkspace(a.projectId, a.sessionId),
					},
				);
			await this.publish();
			// Keep durable identity and block new work until recovery is verified.
		}
	}
	private blockRecovery(
		session: DesktopSession,
		error: unknown,
		dockerChecked: boolean,
	) {
		this.recoveryBlocked = true;
		this.recoveryBlockReason =
			dockerChecked && error instanceof SessionWriterRetainedError
				? "host-writer-retained"
				: undefined;
		session.status = "recovery-blocked";
	}
	private snapshot() {
		const state = structuredClone(this.store.state);
		if (state.active) {
			delete state.active.hostReadinessReceipt;
			delete state.active.hostEditReceipts;
		}
		if (this.recoveryBlockReason)
			state.recoveryBlockReason = this.recoveryBlockReason;
		else delete state.recoveryBlockReason;
		if (this.recoveryBlocked && this.hostRestartDiagnostic)
			state.hostRestartDiagnostic = this.hostRestartDiagnostic;
		else delete state.hostRestartDiagnostic;
		return state;
	}
	async publish() {
		if (this.storageStopped)
			throw new Error("App storage is closed for initialization");
		this.store.state.recoveryBlocked = this.recoveryBlocked;
		this.changed(this.snapshot());
		this.saveQueue = this.saveQueue.then(() => this.store.save());
		await this.saveQueue;
	}
	private unavailableRuntimeMessage(): string {
		if (!this.hostAgent)
			return "Docker, worker image, and the selected provider must be available. Check status and build the worker image.";
		if (this.hostCommandProbe)
			return "Docker, configured standalone images (including the readiness probe), and the selected provider must be available. Check Settings for details.";
		if (this.hostWriter)
			return "Docker, the standalone Docker reader and writer, and the selected provider must be available. Check Settings for details.";
		return "Docker, the standalone Docker reader, and the selected provider must be available. Run npm run worker:reader:build.";
	}
	async health(): Promise<Health> {
		if (this.maintenance)
			throw new Error("App writers are stopped for initialization");
		if (this.recoveryBlocked) await this.reconcile();
		const health: Health = {
			checkedAt: Date.now(),
			docker: false,
			ollama: false,
			image: false,
			models: [],
			detail: [],
		};
		if (this.hostAgent)
			health.detail.push(
				"This Host Agent uses a separate profile. Relaunch with ORBIT_APP_HOST_AGENT=0 to open the legacy profile.",
			);
		try {
			await command(dockerPath, ["info", "--format", "{{.ServerVersion}}"]);
			health.docker = true;
			if (this.hostAgent) {
				await this.hostReader.admit();
				await this.hostWriter?.admit();
				await this.hostCommandProbe?.admit();
			} else await command(dockerPath, ["image", "inspect", image]);
			health.image = true;
			if (this.hostAgent && this.hostCommandProbe) {
				health.detail.push(
					this.hostWriter
						? "Host Agent: Docker reads, approved file changes, and one approved fixed readiness probe. No general commands."
						: "Host Agent: Docker reads and one approved fixed readiness probe. No general commands or file changes.",
				);
			} else if (this.hostAgent)
				health.detail.push(
					this.hostWriter
						? "Host Agent development profile: Docker read/search and approved file changes; shell is disabled."
						: "Host Agent development profile: Docker read/search only; shell and file changes are disabled.",
				);
		} catch (e) {
			health.detail.push(String(e));
		}
		try {
			health.catalog = await this.catalog();
			const local = health.catalog.providers.find(
				(provider) => provider.provider === "ollama",
			);
			health.ollama =
				local?.status === "available" || local?.status === "unsupported";
			health.models = local?.models.map((model) => model.model) ?? [];
			health.detail.push(
				...health.catalog.providers
					.filter(
						(provider) =>
							!["available", "unconfigured"].includes(provider.status),
					)
					.map(
						(provider) =>
							`${provider.label}: ${provider.message ?? "Unavailable"}`,
					),
			);
		} catch {
			health.detail.push(
				"Model catalog unavailable; the bundled Core may need updating",
			);
		}

		this.store.state.health = health;
		await this.publish();
		return health;
	}
	async catalog(projectId?: string, refresh = false, sessionId?: string) {
		const project = projectId ? this.store.project(projectId) : undefined;
		return this.models.catalog(
			sessionId && projectId
				? this.store.location(projectId, sessionId).workspace
				: (project?.directory ??
						(project ? this.store.workspace(project.id) : undefined)),
			refresh,
		);
	}
	private async validateModel(
		selection: Selection,
		projectId?: string,
		health?: Health,
		sessionId?: string,
	) {
		const current = health ?? (await this.health());
		// Preserve the legacy Health injection boundary for deterministic local-worker fixtures.
		// Production Health itself obtains these names exclusively from Core's catalog.
		if (selection.provider === "ollama" && !current.catalog) {
			if (!current.models.includes(selection.model))
				throw new Error("Select an installed tool-capable model");
			return;
		}
		requireCatalogSelection(
			await this.catalog(projectId, true, sessionId),
			selection,
		);
	}
	async submit(p: any, scheduled = false) {
		const execution = this.store.state.executions?.find(
			(r) => r.requestId === p.requestId,
		);
		if (this.closed || this.maintenance)
			throw new Error("App writers are stopped or closing");
		if (this.admitted || this.store.state.active)
			throw new Error("A worker is already active");
		if (this.recoveryBlocked)
			throw new Error("Previous worker recovery is blocked");
		const session = this.store.session(p.projectId, p.sessionId);
		if (session.archived || this.store.project(p.projectId).archived)
			throw new Error(
				"Restore the archived Project or conversation before submitting",
			);
		const prompt = text(p.prompt);
		const model = text(p.model, 120);
		const provider = text(p.provider ?? session.provider ?? "ollama", 80);
		identifier(p.requestId);
		if (
			session.events.some(
				(e) =>
					["submission", "submission-accepted"].includes(e.type) &&
					e.data.requestId === p.requestId,
			)
		)
			throw new Error("Duplicate request");
		this.admitted = true;
		this.admittingSessionId = session.id;
		const epoch = ++this.epoch;
		const run: RunControl = {
			session,
			projectId: p.projectId,
			sessionId: p.sessionId,
			requestId: p.requestId,
			execution,
			rawStatus: "starting",
			terminal: false,
			finished: false,
			modelCancelled: false,
			independentFailure: false,
		};
		this.currentRun = run;
		try {
			const acceptedAt = Date.now();
			if (!scheduled) {
				const sequence = (this.store.state.submissionSequence ?? 0) + 1;
				if (!Number.isSafeInteger(sequence))
					throw new Error("Submission sequence exhausted");
				this.store.state.submissionSequence = sequence;
				session.lastUserSubmission = { at: acceptedAt, sequence };
			}
			session.events.push({
				id: randomUUID(),
				type: "submission-accepted",
				at: new Date(acceptedAt).toISOString(),
				data: {
					requestId: p.requestId,
					origin: scheduled ? "schedule" : "user",
				},
			});
			await this.publish();
			await this.titles.interrupt();
			await this.knowledge.interrupt();
			if (epoch !== this.epoch || this.closed || this.maintenance)
				throw new Error("Submission cancelled");
			await this.titles.provision(
				p.projectId,
				session,
				prompt,
				model,
				provider === "ollama",
			);
			if (epoch !== this.epoch || this.closed || this.maintenance)
				throw new Error("Submission cancelled");
			const health = await this.health();
			if (epoch !== this.epoch || this.closed || this.maintenance)
				throw new Error("Submission cancelled");
			if (this.recoveryBlocked)
				throw new Error(
					"Previous worker recovery is blocked; reconnect Docker first",
				);
			if (
				!health.docker ||
				!health.image ||
				(provider === "ollama" && !health.ollama)
			)
				throw new Error(this.unavailableRuntimeMessage());
			await this.validateModel(
				{ model, provider },
				p.projectId,
				health,
				p.sessionId,
			);
			const workspace = await this.store.executionWorkspace(
				p.projectId,
				p.sessionId,
			);
			if (epoch !== this.epoch || this.closed || this.maintenance)
				throw new Error("Submission cancelled");
			session.status = "starting";
			session.model = model;
			session.provider = provider;
			if (execution) execution.status = "starting";
			session.events.push({
				id: randomUUID(),
				type: "submission",
				at: new Date().toISOString(),
				data: { requestId: p.requestId, prompt, model, provider },
			});
			const active: NonNullable<Snapshot["active"]> = {
				projectId: p.projectId,
				sessionId: p.sessionId,
				...(this.hostAgent ? { runtime: "host-v1" as const } : {}),
			};
			this.store.state.active = active;
			await this.publish();
			if (epoch !== this.epoch || this.closed || this.maintenance)
				throw new Error("Submission cancelled");
			const projectContext = await this.knowledge.prepare(
				p.projectId,
				p.sessionId,
				p.requestId,
				prompt,
			);
			if (epoch !== this.epoch || this.closed || this.maintenance)
				throw new Error("Submission cancelled");
			const core = this.store.location(p.projectId, p.sessionId).core;
			const instructions = this.store.project(p.projectId).instructions;
			const config = {
				sessionId: p.sessionId,
				requestId: p.requestId,
				projectContext,
				prompt: instructions
					? this.hostAgent
						? `Project guidance:\n${instructions}\n\nUser task:\n${prompt}`
						: `Project guidance (follow applicable workspace ORBIT.md / AGENTS.md instructions):\n${instructions}\n\nUser task:\n${prompt}`
					: prompt,
				model,
				provider,
			};
			const event = (e: any) => this.receiveEvent(run, e);
			const worker = this.hostAgent
				? new HostAgentRun(
						workspace,
						core,
						{
							...config,
							recordRecoveryIdentity: async (identity) => {
								if (
									this.store.state.active !== active ||
									active.readerOwner !== identity.executorOwner ||
									active.hostRecovery
								)
									throw new Error(
										"Host recovery identity no longer matches the active run",
									);
								active.hostRecovery = identity;
								await this.publish();
							},
							recordApprovalAttempt: async (attempt) => {
								if (this.store.state.active !== active || !active.hostRecovery)
									throw new Error(
										"Cannot record approval outside its active Host run",
									);
								active.hostApprovalAttempts ??= [];
								active.hostApprovalAttempts.push(attempt);
								await this.publish();
							},
							recordEditReceipt: async (receipt) => {
								const identity = active.hostRecovery;
								const attempts = active.hostApprovalAttempts?.filter(
									(attempt) =>
										attempt.operationId === receipt.approval.operationId ||
										attempt.approvalId === receipt.approval.approvalId,
								);
								const [attempt] = attempts ?? [];
								const receipts = active.hostEditReceipts ?? [];
								if (
									this.store.state.active !== active ||
									active.workspaceMutations !== true ||
									receipt.sessionId !== active.sessionId ||
									receipt.orbitRunId !== identity?.orbitRunId ||
									receipt.storagePairId !== identity?.storagePairId ||
									receipt.executorOwner !== identity?.executorOwner ||
									receipt.image !== identity?.writerImage ||
									receipt.workspace !== workspace ||
									!/^[a-f0-9]{64}$/.test(receipt.containerId) ||
									attempts?.length !== 1 ||
									attempt?.digest !== receipt.approval.digest ||
									attempt.approvalId !== receipt.approval.approvalId ||
									attempt.operationId !== receipt.approval.operationId ||
									receipts.some(
										(r) => r.approval.operationId === attempt.operationId,
									)
								)
									throw new Error(
										"Edit receipt does not match the active Host run",
									);
								active.hostEditReceipts = [...receipts, receipt];
								await this.publish();
							},
							recordReadinessReceipt: async (receipt) => {
								const identity = active.hostRecovery;
								const attempts = active.hostApprovalAttempts?.filter(
									(attempt) =>
										attempt.operationId === receipt.approval.operationId &&
										attempt.approvalId === receipt.approval.approvalId &&
										attempt.digest === receipt.approval.digest,
								);
								if (
									this.store.state.active !== active ||
									active.workspaceReadiness !== true ||
									active.hostReadinessReceipt ||
									receipt.sessionId !== active.sessionId ||
									receipt.orbitRunId !== identity?.orbitRunId ||
									receipt.storagePairId !== identity?.storagePairId ||
									receipt.executorOwner !== identity?.executorOwner ||
									receipt.image !== identity?.readinessImage ||
									!/^[0-9a-f]{64}$/.test(receipt.containerId) ||
									attempts?.length !== 1
								)
									throw new Error(
										"Readiness receipt does not match the active Host run",
									);
								active.hostReadinessReceipt = receipt;
								await this.publish();
							},
						},
						event,
						(route, body, signal) =>
							this.models.request(
								workspace,
								{ provider, model },
								route,
								body,
								signal,
							),
						this.hostReader,
						this.hostWriter,
						this.hostCommandProbe,
					)
				: this.factory(
						workspace,
						core,
						{
							...config,
							workspaceMutations:
								process.env.ORBIT_APP_DOCKER_WORKSPACE_MUTATIONS === "1",
							workspaceReads:
								process.env.ORBIT_APP_DOCKER_WORKSPACE_READS === "1",
						},
						event,
					);
			this.worker = worker;
			if (this.store.state.active) {
				if (this.hostAgent) {
					this.store.state.active.readerOwner = worker.name;
					if (this.hostCommandProbe)
						this.store.state.active.workspaceReadiness = true;
					if (worker.workspaceMutationsEnabled)
						this.store.state.active.workspaceMutations = true;
				} else {
					this.store.state.active.containerName = worker.name;
					if (worker.workspaceMutationsEnabled)
						this.store.state.active.workspaceMutations = true;
					if (worker.workspaceReadsEnabled)
						this.store.state.active.workspaceReads = true;
				}
			}
			await this.publish();
			if (epoch !== this.epoch || this.closed || this.maintenance) {
				await worker.stop();
				this.worker = undefined;
				delete this.store.state.active;
				session.status = "cancelled";
				await this.publish();
				throw new Error("Submission cancelled");
			}
			this.workerFinished = worker
				.start()
				.catch((e) => {
					this.receiveEvent(run, { type: "error", data: String(e) });
				})
				.finally(async () => {
					if (
						!run.terminal &&
						!["failed", "cancelling"].includes(session.status)
					)
						run.rawStatus = "interrupted";
					session.status = displayedStatus(run, true);
					run.finished = true;
					try {
						await worker.confirmGone();
						if (
							this.store.state.active?.[
								this.hostAgent ? "readerOwner" : "containerName"
							] === worker.name
						)
							delete this.store.state.active;
					} catch (error) {
						this.blockRecovery(
							session,
							error,
							worker instanceof HostAgentRun && worker.confirmedDockerCleanup,
						);
					}
					if (execution) {
						execution.status = session.status;
						execution.endedAt = Date.now();
						if (!run.terminal)
							execution.events.push({
								id: randomUUID(),
								type: "ended",
								at: new Date().toISOString(),
								data: session.status,
							});
					}
					await this.publish();
					if (this.worker === worker) this.worker = undefined;
					this.admitted = false;
					this.admittingSessionId = undefined;
					if (this.currentRun === run) this.currentRun = undefined;
					this.titles.kick();
					this.knowledge.kick();
				});
			return { accepted: true };
		} catch (e) {
			try {
				if (epoch !== this.epoch) {
					session.status = "cancelled";
					const owned = this.store.state.active;
					const worker = this.worker;
					if (worker) {
						try {
							await worker.confirmGone();
							if (this.store.state.active === owned)
								delete this.store.state.active;
						} catch (error) {
							this.blockRecovery(
								session,
								error,
								worker instanceof HostAgentRun && worker.confirmedDockerCleanup,
							);
						}
					} else if (this.store.state.active === owned)
						delete this.store.state.active;
					await this.publish();
				}
			} finally {
				this.admitted = false;
				this.admittingSessionId = undefined;
				if (this.currentRun === run) this.currentRun = undefined;
			}
			throw e;
		}
	}

	private receiveEvent(run: RunControl, event: any) {
		if (this.storageStopped) return;
		const session = run.session;
		const record = {
			id: randomUUID(),
			requestId: run.requestId,
			type: event.type,
			at: new Date().toISOString(),
			data: event.data,
		};
		session.events.push(record);
		run.execution?.events.push(record);
		if (run.finished || this.currentRun !== run) {
			void this.publish().catch(() => {});
			return;
		}
		this.updateRun(run, event);
		session.status = displayedStatus(run);
		if (event.type === "result") session.answer = event.data.answer;
		if (run.execution) {
			run.execution.status = session.status;
			const orbitRunId = event.data?.runId ?? event.data?.runtime?.runId;
			if (typeof orbitRunId === "string") run.execution.orbitRunId = orbitRunId;
			if (event.type === "result") run.execution.answer = event.data.answer;
		}
		void this.publish().catch(() => {});
	}
	private updateRun(run: RunControl, event: any) {
		if (event.type === "model-cancelled") run.modelCancelled = true;
		if (event.type === "error") {
			run.rawStatus = "failed";
			const cancelled = /^Error: (Worker cancelled|Cancelled|Stopped)$/.test(
				String(event.data),
			);
			if (cancelled) run.modelCancelled = true;
			else run.independentFailure = true;
		}
		if (event.type === "approval" && !run.terminal)
			run.rawStatus = "awaiting-approval";
		if (event.type === "run" && !run.terminal) run.rawStatus = event.data.phase;
		const result =
			event.type === "result" ? event.data.runtime : event.data?.result;
		if (result?.outcome) {
			run.terminal = true;
			run.rawStatus = result.outcome;
		}
	}
	async cancel() {
		const run = this.currentRun;
		if (!run) return;
		if (!run.cancellation) {
			run.cancellation = {
				at: new Date().toISOString(),
				effective: !run.terminal && !run.independentFailure,
			};
			if (run.cancellation.effective) ++this.epoch;
			const record = {
				id: randomUUID(),
				requestId: run.requestId,
				type: "cancel-requested",
				at: run.cancellation.at,
				data: { requestId: run.requestId, ...run.cancellation },
			};
			const session = run.session;
			session.events.push(record);
			run.execution?.events.push(record);
			session.status = displayedStatus(run);
			if (run.execution) run.execution.status = session.status;
			await this.publish();
		}
		await this.worker?.stop();
	}

	private requireRenameRevision(p: any) {
		identifier(p.operationId);
		if (!Number.isSafeInteger(p.expectedRevision) || p.expectedRevision < 0)
			throw new Error(
				"Expected name revision is required; refresh before renaming",
			);
	}

	private async stopForInitialization(
		mode: InitializationMode,
		includeSettings: boolean,
	) {
		if (
			!["settings", "data", "all"].includes(mode) ||
			(mode !== "data" && includeSettings !== true)
		)
			throw new Error(
				"Select a valid scope and explicitly include its settings",
			);
		this.maintenance = true;
		++this.epoch;
		this.maintenanceError = undefined;
		try {
			await this.initialization.mark("stopping");
			if (!this.storageStopped) {
				await this.titles.close();
				await this.knowledge.close();
				await this.cancel();
				const drained = await Promise.allSettled(this.operations);
				const failed = drained.find(
					(result) =>
						result.status === "rejected" &&
						!/Submission cancelled|App writers are stopped or closing/.test(
							String(result.reason),
						),
				);
				if (failed?.status === "rejected") throw failed.reason;
				await this.workerFinished;
				await this.worker?.confirmGone();
				if (this.recoveryBlocked || this.store.state.active || this.admitted)
					throw new Error(
						"Writer shutdown is not confirmed; initialization refused",
					);
				await this.saveQueue;
				await this.store.close();
				this.storageStopped = true;
			}
			await this.initialization.mark("stopped");
			return await this.initialization.review(mode, includeSettings);
		} catch (error) {
			this.maintenanceError = String(error);
			await this.initialization.mark("failed", this.maintenanceError);
			throw error;
		} finally {
			this.store.state.maintenance = {
				error: this.maintenanceError,
				complete: this.initialization.completed,
			};
			this.changed(this.snapshot());
		}
	}
	dispatch(commandName: string, p: any = {}): Promise<any> {
		if (this.closed) return Promise.reject(new Error("App is closing"));
		if (this.hostAgent && commandName.startsWith("initialization-")) {
			const reason =
				"Initialization is not available in the separate Host Agent development profile.";
			return commandName === "initialization-status"
				? Promise.resolve({ available: false, reason, root: this.store.root })
				: Promise.reject(new Error(reason));
		}
		if (commandName === "initialization-status")
			return Promise.resolve({
				...initializationAvailability,
				root: this.store.root,
				maintenance: this.maintenance,
				error: this.maintenanceError,
				complete: this.initialization.completed,
				plan: this.initialization.finalPreview,
			});
		if (
			commandName === "initialization-stop" ||
			commandName === "initialization-execute"
		) {
			if (this.initialization.completed)
				return Promise.reject(
					new Error("Initialization completed; restart the App"),
				);
			if (this.maintenanceTask)
				return Promise.reject(
					new Error("Initialization operation already running"),
				);
			if (
				commandName === "initialization-execute" &&
				(!this.maintenance || !this.storageStopped)
			)
				return Promise.reject(
					new Error("Stop and verify all writers before initialization"),
				);
			const operation =
				commandName === "initialization-stop"
					? this.stopForInitialization(p.mode, p.includeSettings)
					: this.initialization.execute(p).catch((error) => {
							this.maintenanceError = String(error);
							throw error;
						});
			this.maintenanceTask = operation;
			void operation
				.finally(() => {
					this.maintenanceTask = undefined;
				})
				.catch(() => {});
			return operation;
		}
		if (this.maintenance) {
			if (commandName === "snapshot") return Promise.resolve(this.snapshot());
			return Promise.reject(
				new Error(
					"App writers are stopped for initialization; review or restart after completion",
				),
			);
		}
		const operation = this.dispatchCommand(commandName, p);
		this.operations.add(operation);
		void operation
			.finally(() => this.operations.delete(operation))
			.catch(() => {});
		return operation;
	}
	private async dispatchCommand(commandName: string, p: any) {
		if (
			["move-session", "rename-session"].includes(commandName) &&
			this.admittingSessionId === p.sessionId
		)
			throw new Error("Running or recovery-pending sessions cannot be changed");
		switch (commandName) {
			case "initialization-preview":
				return this.initialization.preview(p.mode, p.includeSettings);
			case "tick":
				return this.tickOnce(p.now);
			case "snapshot":
				await this.store.refreshNames();
				return this.snapshot();
			case "model-catalog":
				return this.catalog(p.projectId, p.refresh === true, p.sessionId);
			case "health":
				return this.health();
			case "create-project": {
				const result = await this.store.createProject(
					p.name,
					p.directory,
					p.instructions,
				);
				await this.publish();
				return result;
			}
			case "edit-project": {
				this.requireRenameRevision(p);
				const result = await this.store.editProject(p);
				await this.publish();
				return result;
			}
			case "default-model": {
				const provider = text(p.provider, 80);
				const model = text(p.model, 120);
				const key = "default";
				const revision = (this.modelSelectionVersions.get(key) ?? 0) + 1;
				this.modelSelectionVersions.set(key, revision);
				await this.validateModel({ model, provider });
				if (this.modelSelectionVersions.get(key) !== revision)
					throw new Error("Model selection superseded");
				const previous = this.store.state.defaultModel;
				this.store.state.defaultModel = { model, provider };
				try {
					await this.publish();
				} catch (error) {
					this.store.state.defaultModel = previous;
					this.changed(this.snapshot());
					throw error;
				}
				return this.store.state.defaultModel;
			}
			case "select-model": {
				const session = this.store.session(p.projectId, p.sessionId);
				if (
					["interrupted", "recovery-pending", "recovery-blocked"].includes(
						session.status,
					)
				)
					throw new Error("Recover the conversation before changing model");
				const model = text(p.model, 120);
				const provider = text(p.provider ?? session.provider ?? "ollama", 80);
				const key = session.id;
				const revision = (this.modelSelectionVersions.get(key) ?? 0) + 1;
				this.modelSelectionVersions.set(key, revision);
				await this.validateModel(
					{ model, provider },
					p.projectId,
					undefined,
					p.sessionId,
				);
				if (this.modelSelectionVersions.get(key) !== revision)
					throw new Error("Model selection superseded");
				if (
					this.store.session(p.projectId, p.sessionId) !== session ||
					(this.admittingSessionId === session.id && !this.worker)
				)
					throw new Error("Conversation changed during model selection");
				const previous = { model: session.model, provider: session.provider };
				session.model = model;
				session.provider = provider;
				try {
					await this.publish();
				} catch (error) {
					session.model = previous.model;
					session.provider = previous.provider;
					this.changed(this.snapshot());
					throw error;
				}
				return session;
			}
			case "rename-project": {
				this.requireRenameRevision(p);
				const result = await this.store.renameProject(p);
				await this.publish();
				return result;
			}
			case "rename-session": {
				this.requireRenameRevision(p);
				this.store.assertMovable(p.projectId, p.sessionId);
				await this.titles.interrupt(p.sessionId);
				const result = await this.store.renameSession(p);
				await this.publish();
				return result;
			}
			case "archive-project":
			case "archive-session":
				await this.knowledge.interrupt();
				await this.titles.interrupt(p.sessionId);
				await this.store.setArchived(
					p.projectId,
					commandName === "archive-session" ? p.sessionId : undefined,
					p.archived,
				);
				await this.publish();
				return;
			case "knowledge-status":
				this.store.project(p.projectId);
				return this.knowledge.status(p.projectId);
			case "knowledge-control":
				this.store.project(p.projectId);
				return this.knowledge.configure(p.projectId, p.enabled, p.limits);
			case "knowledge-edit":
				this.store.project(p.projectId);
				return this.knowledge.edit(
					p.projectId,
					p.id,
					text(p.body, 8192),
					p.retired,
					p.expectedRevision,
				);
			case "move-session": {
				await this.knowledge.interrupt();
				const target = p.targetProjectId || (await this.store.chats()).id;
				const result = await this.store.moveSession({
					...p,
					targetProjectId: target,
				});
				await this.publish();
				await this.knowledge.synchronize(p.sessionId);
				return { ...result, projectId: target };
			}
			case "create-session": {
				if (!p.projectId)
					p = { ...p, projectId: (await this.store.chats()).id };
				const result = await this.store.createSession(p.projectId);
				await this.publish();
				return { ...result, projectId: p.projectId };
			}
			case "submit":
				return this.submit(p);
			case "cancel":
				return this.cancel();
			case "approve": {
				if (!this.worker) throw new Error("No active worker");
				const active = this.store.state.active;
				await this.worker.approve(p.id, p.approve);
				if (active && this.store.state.active === active) {
					const event = {
						id: randomUUID(),
						type: "approval-decision",
						at: new Date().toISOString(),
						data: { id: p.id, approve: p.approve },
					};
					this.store
						.session(active.projectId, active.sessionId)
						.events.push(event);
					const execution = this.store.state.executions?.find(
						(r) => r.sessionId === active.sessionId && !r.endedAt,
					);
					execution?.events.push(event);
				}
				await this.publish();
				return;
			}
			case "artifacts": {
				if (this.hostAgent)
					throw new Error(
						"Artifact listing is unavailable in the Host Agent development profile",
					);
				const entries = await fs.readdir(
					p.sessionId
						? this.store.location(p.projectId, p.sessionId).workspace
						: (this.store.project(p.projectId).directory ??
								this.store.workspace(p.projectId)),
					{ withFileTypes: true },
				);
				return entries.filter((e) => e.isFile()).map((e) => e.name);
			}
			case "appearance": {
				if (!["system", "light", "dark"].includes(p.value))
					throw new Error("Invalid appearance");
				this.store.state.appearance = p.value;
				await this.publish();
				return;
			}
			case "update-schedule":
			case "schedule": {
				this.store.session(p.projectId, p.sessionId);
				const existing =
					commandName === "update-schedule"
						? this.store.state.schedules.find((s) => s.id === identifier(p.id))
						: undefined;
				if (commandName === "update-schedule" && !existing)
					throw new Error("Schedule not found");
				if (
					existing &&
					(existing.projectId !== p.projectId ||
						existing.sessionId !== p.sessionId)
				)
					throw new Error("Schedule moved; refresh before editing.");
				const creationInput = JSON.stringify([
					p.projectId,
					p.sessionId,
					text(p.prompt),
					text(p.model, 120),
					...(p.provider && p.provider !== "ollama"
						? [text(p.provider, 80)]
						: []),
					p.timing ?? [p.nextAt, p.intervalMs],
				]);
				if (!existing && p.operationId) {
					identifier(p.operationId);
					const prior = this.store.state.schedules.find(
						(s) => s.creationId === p.operationId,
					);
					if (prior) {
						if (prior.creationInput !== creationInput)
							throw new Error(
								"Schedule creation input changed; start a new task.",
							);
						await this.publish();
						return prior;
					}
				}
				let plan = existing?.plan;
				let at = existing?.nextAt;
				let interval = existing?.intervalMs ?? 0;
				if (p.timing) {
					plan = resolveSchedule(p.timing, Date.now());
					at = plan.firstAt;
					interval =
						plan.repeat.kind === "interval" ? plan.repeat.minutes * 60000 : 0;
				} else if (!existing) {
					at = Number(p.nextAt);
					interval = Number(p.intervalMs);
					if (
						!Number.isFinite(at) ||
						at <= Date.now() ||
						![0, 3600000, 86400000].includes(interval)
					)
						throw new Error("Invalid schedule");
				}

				const s = {
					id: existing?.id ?? randomUUID(),
					creationId: existing?.creationId ?? p.operationId,
					creationInput: existing?.creationInput ?? creationInput,
					plan,
					projectId: p.projectId,
					sessionId: p.sessionId,
					prompt: text(p.prompt),
					model: text(p.model, 120),
					provider: text(p.provider ?? "ollama", 80),
					nextAt: Number(at),
					intervalMs: interval,
					enabled: existing?.enabled ?? true,
				};
				if (existing) Object.assign(existing, s);
				else this.store.state.schedules.push(s);
				await this.publish();
				return s;
			}
			case "enable-schedule":
			case "delete-schedule":
			case "disable-schedule": {
				this.knowledge.kick();
				const s = this.store.state.schedules.find(
					(s) => s.id === identifier(p.id),
				);
				if (!s) throw new Error("Schedule not found");
				if (commandName === "delete-schedule") {
					if (p.confirmation !== s.id)
						throw new Error("Confirm deletion of this scheduled task.");
					// Definitions only: admitted executions, history, chats and files survive.
					this.store.state.schedules = this.store.state.schedules.filter(
						(item) => item.id !== s.id,
					);
				} else if (commandName === "enable-schedule") {
					if (s.enabled) return s;
					const oneTime = s.plan
						? s.plan.repeat.kind === "none"
						: s.intervalMs === 0;
					if (
						oneTime &&
						this.store.state.executions?.some(
							(run) => run.scheduleId === s.id && run.dueAt === s.nextAt,
						)
					)
						throw new Error(
							"This one-time task was already admitted. Edit its first-run time before enabling.",
						);
					s.nextAt = resumeOccurrence(s, Date.now());
					s.enabled = true;
				} else s.enabled = false;
				await this.publish();
				return s;
			}
			default:
				throw new Error("Unknown command");
		}
	}
	tick(now = Date.now()) {
		if (this.closed || this.maintenance) return Promise.resolve();
		return this.dispatch("tick", { now });
	}
	private async tickOnce(now = Date.now()) {
		if (this.ticking) return;
		this.ticking = true;
		try {
			if (
				this.admitted ||
				this.closed ||
				this.maintenance ||
				this.recoveryBlocked ||
				this.store.state.active
			)
				return;
			const s = this.store.state.schedules.find(
				(s) =>
					s.enabled &&
					s.nextAt <= now &&
					!this.store.project(s.projectId).archived &&
					!this.store.session(s.projectId, s.sessionId).archived,
			);
			if (!s) {
				this.knowledge.poll();
				return;
			}
			const execution = {
				id: randomUUID(),
				scheduleId: s.id,
				projectId: s.projectId,
				sessionId: s.sessionId,
				projectName: this.store.project(s.projectId).name,
				requestId: randomUUID(),
				dueAt: s.nextAt,
				startedAt: now,
				prompt: s.prompt,
				model: s.model,
				provider: s.provider ?? "ollama",
				status: "starting",
				events: [] as any[],
			};
			this.store.state.executions ??= [];
			this.store.state.executions.push(execution);
			const next = s.plan
				? nextOccurrence(s.plan, now)
				: s.intervalMs > 0
					? s.nextAt +
						(Math.floor((now - s.nextAt) / s.intervalMs) + 1) * s.intervalMs
					: undefined;
			s.enabled = next !== undefined;
			if (next !== undefined) s.nextAt = next;
			await this.publish();
			try {
				await this.submit(
					{
						projectId: execution.projectId,
						sessionId: execution.sessionId,
						prompt: execution.prompt,
						model: execution.model,
						provider: execution.provider ?? "ollama",
						requestId: execution.requestId,
					},
					true,
				);
			} catch (e) {
				const session = this.store.session(s.projectId, s.sessionId);
				const cancelled =
					execution.events.some(
						(event) =>
							event.type === "cancel-requested" &&
							event.requestId === execution.requestId &&
							event.data.effective,
					) && session.status === "cancelled";
				execution.status = cancelled ? "cancelled" : "failed";
				Object.assign(execution, { endedAt: Date.now() });
				execution.events.push({
					id: randomUUID(),
					type: "error",
					at: new Date().toISOString(),
					data: String(e),
				});
				session.events.push({
					id: randomUUID(),
					type: "schedule-error",
					at: new Date().toISOString(),
					data: String(e),
				});
				await this.publish();
			}
		} finally {
			this.ticking = false;
		}
	}

	async close() {
		this.closed = true;
		if (this.maintenance) {
			await this.maintenanceTask?.catch(() => {});
			if (!this.storageStopped) {
				await this.titles.close();
				await this.knowledge.close();
				await this.cancel();
				await Promise.allSettled(this.operations);
				await this.workerFinished;
				await this.saveQueue;
				await this.store.close();
				this.storageStopped = true;
			}
			return;
		}
		await this.titles.close();
		await this.knowledge.close();
		await this.cancel();
		await Promise.allSettled(this.operations);
		await this.workerFinished;
		await this.saveQueue;
		await this.store.close();
	}
}
