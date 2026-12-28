import "../platform/node.js"
import { randomBytes, timingSafeEqual } from "node:crypto"
import type { AdministrationEvent } from "../administration-events.js"
import { UnknownDeadRow } from "../dead-letter-scopes.js"
import type { ActorDiagnostics } from "../diagnostics.js"
import type { DoctorReport } from "../doctor.js"
import { Unauthorized, SolidObjectsError } from "../errors.js"
import type { ReconciliationInstance, ReconciliationPage } from "../reconciliation.js"
import type { RedriveStatus, RedriveTask } from "../redrive.js"
import {
  DASHBOARD_CHARTS_JAVASCRIPT,
  DASHBOARD_JAVASCRIPT,
  DASHBOARD_STYLESHEET,
} from "./assets.js"
import { deadLetterList } from "./dead-letter-list.js"
import { deadRowList } from "./dead-row-list.js"
import { mailboxList } from "./mailbox-list.js"
import { DASHBOARD_COLUMNS, DashboardView, escapeHtml } from "./render.js"
import { DashboardStore, type DashboardStatistics } from "./store.js"
import type {
  DashboardAccess,
  DashboardChartLibrary,
  DashboardExtension,
  DashboardMiddleware,
  DashboardOptions,
  DashboardPage,
  DashboardPolicy,
  DashboardRequestContext,
  DashboardRoute,
  DashboardRouteContext,
  DashboardTab,
  SolidObjectsDashboardContract,
} from "./types.js"

export type {
  DashboardAccess,
  DashboardChartLibrary,
  DashboardExtension,
  DashboardMiddleware,
  DashboardMiddlewareInput,
  DashboardOptions,
  DashboardPage,
  DashboardPolicy,
  DashboardRenderer,
  DashboardRenderInput,
  DashboardRequestContext,
  DashboardRoute,
  DashboardRouteContext,
  DashboardSession,
  DashboardTab,
  NodeDashboardHandler,
  NodeDashboardHandlerOptions,
  NodeDashboardRequestContextResolver,
  SolidObjectsDashboardContract,
} from "./types.js"
export { createNodeDashboardHandler } from "./node.js"

const CHART_LIBRARY_URL = "https://cdn.jsdelivr.net/npm/chart.js@4.5.0/dist/chart.umd.min.js"
const CHART_LIBRARY_INTEGRITY =
  "sha384-XcdcwHqIPULERb2yDEM4R0XaQKU3YnDsrTmjACBZyfdVVqjh6xQ4/DCMd7XLcA6Y"
const CSRF_SESSION_KEY = "solid_objects.dashboard.csrf"
const TOKEN_BYTES = 32
const MAXIMUM_FORM_BYTES = 65_536

const DEFAULT_TABS: readonly DashboardTab[] = [
  { label: "Dashboard", path: "/" },
  { label: "Instances", path: "/instances" },
  { label: "Mailbox", path: "/mailbox" },
  { label: "Reminders", path: "/reminders" },
  { label: "Effects", path: "/effects" },
  { label: "Broadcasts", path: "/broadcasts" },
  { label: "Dead letters", path: "/dead-letters" },
  { label: "Processes", path: "/processes" },
  { label: "Audit events", path: "/audit-events" },
  { label: "Redrives", path: "/redrives" },
  { label: "Reconciliation", path: "/reconciliation" },
  { label: "Doctor", path: "/doctor" },
]

interface MatchedRoute {
  readonly route: DashboardRoute
  readonly params: Readonly<Record<string, string>>
}

interface InternalDashboardRouteContext extends DashboardRouteContext {
  readonly view: DashboardView
  readonly form: URLSearchParams
}

export class SolidObjectsDashboard implements SolidObjectsDashboardContract {
  readonly mountPath: string
  private readonly access: DashboardAccess
  private readonly store: DashboardStore
  private readonly routes: readonly DashboardRoute[]
  private readonly tabs: readonly DashboardTab[]
  private readonly renderers
  private readonly middleware: readonly DashboardMiddleware[]
  private readonly chartLibrary: DashboardChartLibrary

  constructor(private readonly options: DashboardOptions) {
    this.mountPath = normalizeMountPath(options.mountPath ?? "/solid-objects/dashboard")
    this.access = dashboardAccess(options.access)
    this.store = new DashboardStore(options.runtime)
    const extensions = Object.freeze([...(options.extensions ?? [])])
    this.routes = validateRoutes([...this.builtInRoutes(), ...extensions.flatMap(extensionRoutes)])
    this.tabs = Object.freeze([...DEFAULT_TABS, ...extensions.flatMap(extensionTabs)])
    this.renderers = Object.freeze(
      Object.assign({}, ...extensions.map((extension) => extension.renderers ?? {})),
    )
    this.middleware = Object.freeze([
      ...(options.middleware ?? []),
      ...extensions.flatMap((extension) => extension.middleware ?? []),
    ])
    this.chartLibrary = Object.freeze(
      options.chartLibrary ?? {
        url: CHART_LIBRARY_URL,
        integrity: CHART_LIBRARY_INTEGRITY,
      },
    )
  }

  async fetch(request: Request, requestContext: DashboardRequestContext): Promise<Response> {
    const input = Object.freeze({ request, requestContext })
    const dispatch = this.middleware.reduceRight<() => Promise<Response>>(
      (next, middleware) => () => middleware(input, next),
      () => this.dispatch(request, requestContext),
    )
    try {
      return await dispatch()
    } catch (error) {
      this.options.runtime.settings.logger.error({
        event: "solid_objects.dashboard.error",
        error: error instanceof Error ? error.name : "UnknownError",
      })
      return textResponse("Internal Server Error", { status: 500 })
    }
  }

  private async dispatch(
    request: Request,
    requestContext: DashboardRequestContext,
  ): Promise<Response> {
    const relativePath = this.relativePath(new URL(request.url).pathname)
    if (relativePath === undefined) return cascadeResponse()
    const asset = this.asset(relativePath)
    if (asset) return asset
    const matched = matchRoute({
      routes: this.routes,
      requestMethod: request.method,
      requestPath: relativePath,
    })
    if (!matched) return cascadeResponse()
    if (this.readOnly() && request.method === "POST") return methodNotAllowedResponse()
    const policy = matched.route.policy
    const resourceId = matched.params.id
    if (this.access !== "public-read-only") {
      const authorized = await this.options.runtime.settings.authorizeAdministration({
        action: policy.action,
        resource: policy.resource,
        ...(resourceId === undefined ? {} : { resourceId }),
        authorizationContext: requestContext.authorizationContext,
      })
      if (!authorized) return textResponse("Forbidden", { status: 403 })
    }
    let form: URLSearchParams | undefined
    if (request.method === "POST") {
      form = await validAuthenticityToken(request, requestContext)
      if (!form) return textResponse("Forbidden", { status: 403 })
    }

    const pageResources =
      request.method === "HEAD" || relativePath === "/stats"
        ? undefined
        : await this.pageResources({ request, requestContext, relativePath })
    const routeContext: InternalDashboardRouteContext = Object.freeze({
      request,
      requestContext,
      params: matched.params,
      runtime: this.options.runtime,
      view: pageResources?.view as DashboardView,
      form: form ?? new URLSearchParams(),
      path: (path: string) => this.path(path),
      render: (page: DashboardPage) => {
        if (!pageResources) throw new TypeError("this route cannot render an HTML page")
        return this.htmlResponse(pageResources.view, page)
      },
      escape: escapeHtml,
    })
    try {
      const result = await matched.route.handle(routeContext)
      if (result instanceof Response) return result
      if (!pageResources) throw new TypeError("this route cannot return an HTML page")
      return this.htmlResponse(pageResources.view, result)
    } catch (error) {
      if (error instanceof Unauthorized) return textResponse("Forbidden", { status: 403 })
      throw error
    }
  }

  private async pageResources(options: {
    request: Request
    requestContext: DashboardRequestContext
    relativePath: string
  }): Promise<{ view: DashboardView }> {
    let statistics: DashboardStatistics
    try {
      statistics = await this.store.statistics()
    } catch (error) {
      if (options.relativePath !== "/doctor") throw error
      statistics = emptyStatistics()
    }
    const csrfToken = this.readOnly()
      ? undefined
      : await maskedAuthenticityToken(options.requestContext)
    return {
      view: new DashboardView({
        mountPath: this.mountPath,
        currentPath: options.relativePath,
        currentSearch: new URL(options.request.url).search,
        nonce: randomBytes(16).toString("base64"),
        ...(csrfToken === undefined ? {} : { csrfToken }),
        readOnly: this.readOnly(),
        tabs: this.tabs,
        renderers: this.renderers,
        chartLibrary: this.chartLibrary,
        statistics,
      }),
    }
  }

  private htmlResponse(view: DashboardView, page: DashboardPage): Response {
    return new Response(view.page({ title: page.title, content: page.content }), {
      status: page.status ?? 200,
      headers: this.pageHeaders(view.nonce),
    })
  }

  private pageHeaders(nonce: string): Headers {
    const headers = new Headers({
      "cache-control": "private, no-store",
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    })
    headers.set(
      "content-security-policy",
      contentSecurityPolicy({ library: this.chartLibrary, nonce }),
    )
    return headers
  }

  private builtInRoutes(): readonly DashboardRoute[] {
    return [
      route({
        method: "HEAD",
        path: "/",
        policy: policy("index", "dashboard"),
        handle: async () => {
          await this.store.healthy()
          return new Response(null, {
            status: 200,
            headers: { "cache-control": "private, no-store" },
          })
        },
      }),
      route({
        method: "GET",
        path: "/",
        policy: policy("index", "dashboard"),
        handle: async (context) => {
          const { render, view } = internalContext(context)
          const model = await this.store.dashboard()
          return render({ title: "Dashboard", content: view.dashboard(model) })
        },
      }),
      route({
        method: "GET",
        path: "/stats",
        policy: policy("index", "dashboard"),
        handle: async () => jsonResponse(await this.store.statistics()),
      }),
      route({
        method: "GET",
        path: "/instances",
        policy: policy("index", "instances"),
        handle: async (context) => {
          const { request, view } = internalContext(context)
          const search = new URL(request.url).searchParams
          const page = await this.store.instances(pageOptions(search))
          return { title: "Instances", content: view.instances(page, search) }
        },
      }),
      route({
        method: "GET",
        path: "/instances/:id",
        policy: policy("show", "instances"),
        handle: async (context) => {
          const routeContext = internalContext(context)
          return await this.instancePage(routeContext, {
            id: requiredParam(routeContext.params, "id"),
          })
        },
      }),
      route({
        method: "POST",
        path: "/instances/:id/pause",
        policy: policy("pause", "instances"),
        handle: async (context) => {
          const { params, requestContext } = internalContext(context)
          const id = requiredParam(params, "id")
          const identity = await this.store.instanceIdentity(id)
          if (!identity) return notFoundResponse()
          await this.options.runtime.administration.pause({
            ...identity,
            authorizationContext: requestContext.authorizationContext,
          })
          return redirectResponse(this.path(`/instances/${id}`))
        },
      }),
      route({
        method: "POST",
        path: "/instances/:id/resume",
        policy: policy("resume", "instances"),
        handle: async (context) => {
          const { params, requestContext } = internalContext(context)
          const id = requiredParam(params, "id")
          const identity = await this.store.instanceIdentity(id)
          if (!identity) return notFoundResponse()
          await this.options.runtime.administration.resume({
            ...identity,
            authorizationContext: requestContext.authorizationContext,
          })
          return redirectResponse(this.path(`/instances/${id}`))
        },
      }),
      route({
        method: "POST",
        path: "/instances/:id/destroy",
        policy: policy("destroy", "instances"),
        handle: async (context) => {
          const routeContext = internalContext(context)
          const { form, params, requestContext } = routeContext
          const id = requiredParam(params, "id")
          const identity = await this.store.instanceIdentity(id)
          if (!identity) return notFoundResponse()
          if (form.get("confirm") !== "destroy") {
            return await this.instancePage(routeContext, {
              id,
              error: "Confirm the destruction to destroy this instance",
            })
          }
          // destroy reads only actorType and actorId from the reference.
          await this.options.runtime.destroy(
            {
              actorType: identity.actorType,
              actorId: identity.actorId,
            } as never,
            { authorizationContext: requestContext.authorizationContext },
          )
          return redirectResponse(this.path("/instances"))
        },
      }),
      route({
        method: "GET",
        path: "/mailbox",
        policy: policy("index", "messages"),
        handle: async (context) => {
          const { request, view } = internalContext(context)
          const search = new URL(request.url).searchParams
          const membership = search.get("membership") === "claimed" ? "claimed" : "ready"
          const options = pageOptions(search)
          const actorType = nonBlank(options.actorType)
          const actorId = nonBlank(options.actorId)
          const page =
            actorType === undefined && actorId === undefined
              ? await this.store.mailbox({ ...options, membership })
              : await mailboxList(this.options.runtime, {
                  membership,
                  page: options.page,
                  perPage: options.perPage,
                  actorType,
                  actorId,
                })
          return {
            title: "Mailbox",
            content: `${mailboxFilter(membership, search)}${view.recordsPage({
              title: "Mailbox",
              page,
              columns: DASHBOARD_COLUMNS.messages,
              extraQuery: { membership, actor_type: actorType, actor_id: actorId },
            })}`,
          }
        },
      }),
      route({
        method: "GET",
        path: "/messages/:id",
        policy: policy("show", "messages"),
        handle: async (context) => {
          const { params, view } = internalContext(context)
          const record = await this.store.message(requiredParam(params, "id"))
          if (!record) return notFoundResponse()
          return { title: "Message", content: view.message(record) }
        },
      }),
      route({
        method: "GET",
        path: "/reminders",
        policy: policy("index", "reminders"),
        handle: async (context) => this.remindersPage(internalContext(context)),
      }),
      route({
        method: "POST",
        path: "/reminders/:id/resume",
        policy: policy("resume", "reminders"),
        handle: async (context) => {
          const { params, request, requestContext } = internalContext(context)
          const id = requiredParam(params, "id")
          try {
            await this.options.runtime.reminders.resume(id, {
              authorizationContext: requestContext.authorizationContext,
            })
            return redirectResponse(`${this.path("/reminders")}${new URL(request.url).search}`)
          } catch (error) {
            if (error instanceof Unauthorized || !(error instanceof SolidObjectsError)) throw error
            return this.remindersPage(internalContext(context), `${error.name}: ${error.message}`)
          }
        },
      }),
      route({
        method: "GET",
        path: "/effects",
        policy: policy("index", "effects"),
        handle: async (context) => this.effectsPage(internalContext(context)),
      }),
      route({
        method: "POST",
        path: "/effects/:id/retry",
        policy: policy("retry", "effects"),
        handle: async (context) =>
          this.retryDeadRow({
            context: internalContext(context),
            path: "/effects",
            retry: (id, authorizationContext) =>
              this.options.runtime.deadLetters.effects.retry(id, { authorizationContext }),
            page: (pageContext, error) => this.effectsPage(pageContext, error),
          }),
      }),
      route({
        method: "GET",
        path: "/broadcasts",
        policy: policy("index", "broadcasts"),
        handle: async (context) => this.broadcastsPage(internalContext(context)),
      }),
      route({
        method: "POST",
        path: "/broadcasts/:id/retry",
        policy: policy("retry", "broadcasts"),
        handle: async (context) =>
          this.retryDeadRow({
            context: internalContext(context),
            path: "/broadcasts",
            retry: (id, authorizationContext) =>
              this.options.runtime.deadLetters.broadcasts.retry(id, { authorizationContext }),
            page: (pageContext, error) => this.broadcastsPage(pageContext, error),
          }),
      }),
      route({
        method: "GET",
        path: "/dead-letters",
        policy: policy("index", "dead_letters"),
        handle: async (context) => {
          const { request, view } = internalContext(context)
          const search = new URL(request.url).searchParams
          const options = pageOptions(search)
          const actorType = nonEmpty(search.get("actor_type"))
          const actorId = nonEmpty(search.get("actor_id"))
          const page =
            actorType === undefined && actorId === undefined
              ? await this.store.deadLetters(options)
              : await deadLetterList(this.options.runtime, {
                  page: options.page,
                  perPage: options.perPage,
                  actorType,
                  actorId,
                })
          return {
            title: "Dead letters",
            content: `${deadLettersFilter(context.path("/dead-letters"), search)}${view.recordsPage(
              {
                title: "Dead letters",
                page,
                columns: DASHBOARD_COLUMNS.deadLetters,
                extraQuery: { actor_type: actorType, actor_id: actorId },
                path: "/dead-letters",
              },
            )}`,
          }
        },
      }),
      route({
        method: "GET",
        path: "/dead-letters/:id",
        policy: policy("show", "dead_letters"),
        handle: async (context) => {
          const { params, view } = internalContext(context)
          const record = await this.store.deadLetter(requiredParam(params, "id"))
          if (!record) return notFoundResponse()
          return { title: "Dead letter", content: view.deadLetter(record) }
        },
      }),
      route({
        method: "POST",
        path: "/dead-letters/:id/retry",
        policy: policy("retry", "dead_letters"),
        handle: async (context) => {
          const { params, requestContext, view } = internalContext(context)
          const id = requiredParam(params, "id")
          try {
            await this.options.runtime.deadLetters.retry(id, {
              authorizationContext: requestContext.authorizationContext,
            })
            return redirectResponse(this.path("/dead-letters"))
          } catch (error) {
            if (error instanceof Unauthorized || !(error instanceof SolidObjectsError)) throw error
            const record = await this.store.deadLetter(id)
            if (!record) return notFoundResponse()
            return {
              title: "Dead letter",
              status: 422,
              content: view.deadLetter(record, `${error.name}: ${error.message}`),
            }
          }
        },
      }),
      route({
        method: "GET",
        path: "/processes",
        policy: policy("index", "processes"),
        handle: async (context) =>
          this.statusPage({
            context: internalContext(context),
            title: "Processes",
            statuses: ["running", "draining", "stopped"],
            load: (search) => this.store.processes(pageOptions(search)),
            columns: DASHBOARD_COLUMNS.processes,
          }),
      }),
      route({
        method: "GET",
        path: "/audit-events",
        policy: policy("index", "administration_events"),
        handle: async (context) => this.auditEventsPage(internalContext(context)),
      }),
      route({
        method: "GET",
        path: "/redrives",
        policy: policy("index", "redrives"),
        handle: async (context) => this.redrivesPage(internalContext(context)),
      }),
      route({
        method: "GET",
        path: "/reconciliation",
        policy: policy("index", "instances"),
        handle: async (context) => this.reconciliationPage(internalContext(context)),
      }),
      route({
        method: "GET",
        path: "/doctor",
        policy: policy("doctor", "runtime"),
        handle: async () => this.doctorPage(),
      }),
    ]
  }

  private async instancePage(
    context: InternalDashboardRouteContext,
    options: { id: string; error?: string },
  ): Promise<DashboardPage | Response> {
    const { id, error } = options
    const { requestContext, view } = context
    const detail = await this.store.instance(id)
    if (!detail) return notFoundResponse()
    const actorType = text(detail.instance.actor_type)
    const actorId = text(detail.instance.actor_id)
    let diagnostics: ActorDiagnostics | "unauthorized"
    if (this.access === "public-read-only") {
      diagnostics = "unauthorized"
    } else {
      try {
        diagnostics = await this.options.runtime.diagnostics(
          {
            actorType,
            actorId,
          } as never,
          {
            authorizationContext: requestContext.authorizationContext,
          },
        )
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error
        diagnostics = "unauthorized"
      }
    }
    const content = view.instance(
      detail,
      error === undefined ? { diagnostics } : { diagnostics, error },
    )
    return error === undefined
      ? { title: `${actorType} / ${actorId}`, content }
      : { title: `${actorType} / ${actorId}`, status: 422, content }
  }

  private remindersPage(
    context: InternalDashboardRouteContext,
    error?: string,
  ): Promise<DashboardPage> {
    return this.statusPage({
      context,
      title: "Reminders",
      statuses: ["scheduled", "paused", "completed"],
      load: (search) => this.store.reminders(pageOptions(search)),
      columns: DASHBOARD_COLUMNS.reminders.filter(
        (column) => !this.readOnly() || column.kind !== "resume",
      ),
      path: "/reminders",
      actorFilters: true,
      ...(error === undefined ? {} : { error }),
    })
  }

  private effectsPage(
    context: InternalDashboardRouteContext,
    error?: string,
  ): Promise<DashboardPage> {
    return this.statusPage({
      context,
      title: "Effects",
      statuses: ["pending", "processing", "completed", "dead"],
      load: (search) =>
        deadRowList(this.options.runtime, { kind: "effects", ...pageOptions(search) }),
      columns: DASHBOARD_COLUMNS.effects.filter(
        (column) => !this.readOnly() || column.kind !== "retry",
      ),
      path: "/effects",
      actorFilters: true,
      ...(error === undefined ? {} : { error }),
    })
  }

  private broadcastsPage(
    context: InternalDashboardRouteContext,
    error?: string,
  ): Promise<DashboardPage> {
    return this.statusPage({
      context,
      title: "Broadcasts",
      statuses: ["pending", "processing", "delivered", "dead"],
      load: (search) =>
        deadRowList(this.options.runtime, { kind: "broadcasts", ...pageOptions(search) }),
      columns: DASHBOARD_COLUMNS.broadcasts.filter(
        (column) => !this.readOnly() || column.kind !== "retry",
      ),
      path: "/broadcasts",
      actorFilters: true,
      ...(error === undefined ? {} : { error }),
    })
  }

  private async retryDeadRow(options: {
    context: InternalDashboardRouteContext
    path: string
    retry(id: string, authorizationContext: unknown): Promise<unknown>
    page(context: InternalDashboardRouteContext, error: string): Promise<DashboardPage>
  }): Promise<DashboardPage | Response> {
    const { context } = options
    const { params, request, requestContext } = context
    const id = requiredParam(params, "id")
    try {
      await options.retry(id, requestContext.authorizationContext)
      return redirectResponse(`${this.path(options.path)}${new URL(request.url).search}`)
    } catch (error) {
      if (error instanceof Unauthorized) throw error
      if (error instanceof UnknownDeadRow) return notFoundResponse()
      if (!(error instanceof SolidObjectsError)) throw error
      return options.page(context, `${error.name}: ${error.message}`)
    }
  }

  private async auditEventsPage(context: InternalDashboardRouteContext): Promise<DashboardPage> {
    const search = new URL(context.request.url).searchParams
    const action = nonEmpty(search.get("action"))
    const kind = nonEmpty(search.get("kind"))
    const subjectId = nonEmpty(search.get("subject_id"))
    const rawLimit = nonEmpty(search.get("limit"))
    let events: readonly AdministrationEvent[] = []
    let error: string | undefined
    try {
      events = await this.options.runtime.administrationEvents.all({
        authorizationContext: context.requestContext.authorizationContext,
        ...(action === undefined ? {} : { action }),
        ...(kind === undefined ? {} : { kind }),
        ...(subjectId === undefined ? {} : { subjectId }),
        ...(rawLimit === undefined ? {} : { limit: Number(rawLimit) }),
      })
    } catch (caught) {
      if (!(caught instanceof RangeError)) throw caught
      error = `${caught.name}: ${caught.message}`
    }
    const table = auditEventsTable(events)
    const filters = auditEventsFilter(context.path("/audit-events"), search)
    const content = `${error === undefined ? "" : `<div class="flash-error" role="alert">${escapeHtml(error)}</div>`}${filters}${table}`
    return error === undefined
      ? { title: "Audit events", content }
      : { title: "Audit events", status: 422, content }
  }

  private async redrivesPage(context: InternalDashboardRouteContext): Promise<DashboardPage> {
    const search = new URL(context.request.url).searchParams
    const submitted = nonEmpty(search.get("status"))
    const status = redriveStatus(submitted)
    const invalid = submitted !== undefined && status === undefined
    const tasks = invalid
      ? []
      : await this.options.runtime.redrives.all({
          authorizationContext: context.requestContext.authorizationContext,
          ...(status === undefined ? {} : { status }),
        })
    const filters = redrivesFilter(context.path("/redrives"), search)
    const table = redrivesTable(tasks)
    if (!invalid) return { title: "Redrives", content: `${filters}${table}` }
    const error = `<div class="flash-error" role="alert">${escapeHtml("TypeError: redrive status must be running, completed, or cancelled")}</div>`
    return { title: "Redrives", status: 422, content: `${error}${filters}${table}` }
  }

  private async reconciliationPage(context: InternalDashboardRouteContext): Promise<DashboardPage> {
    const search = new URL(context.request.url).searchParams
    const submittedView = nonEmpty(search.get("view"))
    const view = submittedView ?? "active"
    const filters = reconciliationFilter(context.path("/reconciliation"), search)
    if (view !== "active" && view !== "quiet") {
      const error = `<div class="flash-error" role="alert">${escapeHtml("TypeError: reconciliation view must be active or quiet")}</div>`
      return {
        title: "Reconciliation",
        status: 422,
        content: `${error}${filters}${reconciliationTable({ instances: [], path: context.path })}`,
      }
    }
    const actorType = nonEmpty(search.get("actor_type"))
    const cursor = nonEmpty(search.get("cursor"))
    const rawLimit = nonEmpty(search.get("limit"))
    const rawQuietForMilliseconds = nonEmpty(search.get("quiet_for_ms"))
    const options = {
      authorizationContext: context.requestContext.authorizationContext,
      ...(actorType === undefined ? {} : { actorType }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(rawLimit === undefined ? {} : { limit: Number(rawLimit) }),
    }
    let page: ReconciliationPage
    let error: string | undefined
    try {
      page =
        view === "quiet"
          ? await this.options.runtime.reconciliation.withoutPendingWork({
              ...options,
              quietForMilliseconds:
                rawQuietForMilliseconds === undefined ? 0 : Number(rawQuietForMilliseconds),
            })
          : await this.options.runtime.reconciliation.active(options)
    } catch (caught) {
      if (!(caught instanceof TypeError)) throw caught
      error = `${caught.name}: ${caught.message}`
      page = { items: [], nextCursor: null }
    }
    const errorHtml =
      error === undefined ? "" : `<div class="flash-error" role="alert">${escapeHtml(error)}</div>`
    const table = reconciliationTable({ instances: page.items, path: context.path })
    const nextLink =
      error === undefined && page.nextCursor !== null
        ? reconciliationNextLink({
            path: context.path("/reconciliation"),
            search,
            cursor: page.nextCursor,
          })
        : ""
    const content = `${errorHtml}${filters}${table}${nextLink}`
    return error === undefined
      ? { title: "Reconciliation", content }
      : { title: "Reconciliation", status: 422, content }
  }

  private async doctorPage(): Promise<DashboardPage> {
    const report = await this.options.runtime.doctor.run({ roundTrip: "skip" })
    return { title: "Doctor", content: doctorReport(report) }
  }

  private async statusPage(options: {
    context: InternalDashboardRouteContext
    title: string
    statuses: readonly string[]
    load(search: URLSearchParams): ReturnType<DashboardStore["effects"]>
    columns: readonly (typeof DASHBOARD_COLUMNS.effects)[number][]
    path?: string
    actorFilters?: boolean
    error?: string
  }): Promise<DashboardPage> {
    const search = new URL(options.context.request.url).searchParams
    const status = options.statuses.includes(search.get("status") ?? "")
      ? search.get("status")
      : null
    const actorType = search.get("actor_type")
    const actorId = search.get("actor_id")
    const page = await options.load(search)
    const view = options.context.view
    const content = view.recordsPage({
      title: options.title,
      page,
      columns: options.columns,
      status,
      statuses: options.statuses,
      ...(options.actorFilters
        ? {
            filterInputs: [
              { name: "actor_type", placeholder: "Actor type", value: actorType ?? "" },
              { name: "actor_id", placeholder: "Actor ID", value: actorId ?? "" },
            ],
            extraQuery: { status, actor_type: actorType, actor_id: actorId },
          }
        : {}),
      ...(options.path === undefined ? {} : { path: options.path }),
    })
    if (options.error === undefined) return { title: options.title, content }
    return {
      title: options.title,
      status: 422,
      content: `<div class="flash-error" role="alert">${escapeHtml(options.error)}</div>${content}`,
    }
  }

  private asset(relativePath: string): Response | undefined {
    if (relativePath === "/assets/application.css") {
      return assetResponse(DASHBOARD_STYLESHEET, "text/css; charset=utf-8")
    }
    if (relativePath === "/assets/application.js") {
      return assetResponse(DASHBOARD_JAVASCRIPT, "text/javascript; charset=utf-8")
    }
    if (relativePath === "/assets/charts.js") {
      return assetResponse(DASHBOARD_CHARTS_JAVASCRIPT, "text/javascript; charset=utf-8")
    }
    return undefined
  }

  private relativePath(pathname: string): string | undefined {
    if (this.mountPath === "") return pathname || "/"
    if (pathname === this.mountPath) return "/"
    if (!pathname.startsWith(`${this.mountPath}/`)) return undefined
    return pathname.slice(this.mountPath.length) || "/"
  }

  private path(path: string): string {
    if (path === "/") return this.mountPath || "/"
    return `${this.mountPath}${path}`
  }

  private readOnly(): boolean {
    return this.access !== "authorized"
  }
}

export function createDashboard(options: DashboardOptions): SolidObjectsDashboard {
  return new SolidObjectsDashboard(options)
}

function route(options: {
  method: DashboardRoute["method"]
  path: string
  policy: DashboardPolicy
  handle: DashboardRoute["handle"]
}): DashboardRoute {
  return Object.freeze(options)
}

function policy(action: string, resource: string): DashboardPolicy {
  return Object.freeze({ action, resource })
}

function validateRoutes(routes: readonly DashboardRoute[]): readonly DashboardRoute[] {
  const identities = new Set<string>()
  return Object.freeze(
    routes.map((item) => {
      if (!item.policy?.action || !item.policy.resource) {
        throw new TypeError(`dashboard route ${item.path} requires an authorization policy`)
      }
      if (!item.path.startsWith("/"))
        throw new TypeError(`dashboard route ${item.path} must start with /`)
      const identity = `${item.method} ${item.path}`
      if (identities.has(identity)) throw new TypeError(`duplicate dashboard route ${identity}`)
      identities.add(identity)
      return Object.freeze(item)
    }),
  )
}

function matchRoute(options: {
  routes: readonly DashboardRoute[]
  requestMethod: string
  requestPath: string
}): MatchedRoute | undefined {
  const { routes, requestMethod, requestPath } = options
  for (const item of routes) {
    if (item.method !== requestMethod) continue
    const patternParts = item.path.split("/")
    const pathParts = requestPath.split("/")
    if (patternParts.length !== pathParts.length) continue
    const params: Record<string, string> = {}
    let matched = true
    for (let index = 0; index < patternParts.length; index += 1) {
      const patternPart = patternParts[index] ?? ""
      const pathPart = pathParts[index] ?? ""
      if (patternPart.startsWith(":")) {
        try {
          params[patternPart.slice(1)] = decodeURIComponent(pathPart)
        } catch {
          matched = false
        }
      } else if (patternPart !== pathPart) {
        matched = false
      }
      if (!matched) break
    }
    if (matched) return { route: item, params: Object.freeze(params) }
  }
  return undefined
}

function extensionRoutes(extension: DashboardExtension): readonly DashboardRoute[] {
  return extension.routes ?? []
}

function extensionTabs(extension: DashboardExtension): readonly DashboardTab[] {
  return extension.tab ? [Object.freeze(extension.tab)] : []
}

async function maskedAuthenticityToken(context: DashboardRequestContext): Promise<string> {
  const session = context.session
  if (!session) throw new TypeError("read-write dashboard access requires a session")
  let raw = await session.read(CSRF_SESSION_KEY)
  if (!raw || !validRawToken(raw)) {
    raw = randomBytes(TOKEN_BYTES).toString("base64url")
    await session.write(CSRF_SESSION_KEY, raw)
  }
  const token = Buffer.from(raw, "base64url")
  const mask = randomBytes(TOKEN_BYTES)
  const masked = Buffer.alloc(TOKEN_BYTES)
  for (let index = 0; index < TOKEN_BYTES; index += 1) masked[index] = mask[index]! ^ token[index]!
  return Buffer.concat([mask, masked]).toString("base64url")
}

async function validAuthenticityToken(
  request: Request,
  context: DashboardRequestContext,
): Promise<URLSearchParams | undefined> {
  const contentLength = Number(request.headers.get("content-length") ?? 0)
  if (contentLength > MAXIMUM_FORM_BYTES) return undefined
  const body = await request.text()
  if (Buffer.byteLength(body) > MAXIMUM_FORM_BYTES) return undefined
  const form = new URLSearchParams(body)
  const submitted = form.get("authenticity_token")
  const raw = await context.session?.read(CSRF_SESSION_KEY)
  if (!submitted || !raw || !validRawToken(raw)) return undefined
  try {
    const encoded = Buffer.from(submitted, "base64url")
    if (encoded.length !== TOKEN_BYTES * 2) return undefined
    const mask = encoded.subarray(0, TOKEN_BYTES)
    const masked = encoded.subarray(TOKEN_BYTES)
    const token = Buffer.alloc(TOKEN_BYTES)
    for (let index = 0; index < TOKEN_BYTES; index += 1)
      token[index] = mask[index]! ^ masked[index]!
    return timingSafeEqual(token, Buffer.from(raw, "base64url")) ? form : undefined
  } catch {
    return undefined
  }
}

function validRawToken(value: string): boolean {
  try {
    return Buffer.from(value, "base64url").length === TOKEN_BYTES
  } catch {
    return false
  }
}

function normalizeMountPath(value: string): string {
  if (value === "/") return ""
  if (!value.startsWith("/")) throw new TypeError("dashboard mountPath must start with /")
  return value.replace(/\/+$/, "")
}

function dashboardAccess(value: DashboardAccess | undefined): DashboardAccess {
  if (value === undefined) return "authorized"
  if (["authorized", "authorized-read-only", "public-read-only"].includes(value)) return value
  throw new TypeError(`unsupported dashboard access mode ${String(value)}`)
}

function deadLettersFilter(path: string, search: URLSearchParams): string {
  const field = (name: string, placeholder: string) =>
    `<input name="${name}" placeholder="${placeholder}" value="${escapeHtml(search.get(name) ?? "")}">`
  return `<form class="filters" method="get" action="${escapeHtml(path)}">${field("actor_type", "Actor type")}${field("actor_id", "Actor ID")}<button type="submit">Filter</button></form>`
}

function mailboxFilter(membership: "ready" | "claimed", search: URLSearchParams): string {
  const field = (name: string, placeholder: string) =>
    `<input name="${name}" placeholder="${placeholder}" value="${escapeHtml(search.get(name) ?? "")}">`
  return `<form class="filters" method="get"><select name="membership"><option value="ready"${membership === "ready" ? " selected" : ""}>Ready</option><option value="claimed"${membership === "claimed" ? " selected" : ""}>Claimed</option></select>${field("actor_type", "Actor type")}${field("actor_id", "Actor ID")}<button type="submit">Filter</button></form>`
}

function auditEventsFilter(path: string, search: URLSearchParams): string {
  const field = (name: string, placeholder: string) =>
    `<input name="${name}" placeholder="${placeholder}" value="${escapeHtml(search.get(name) ?? "")}">`
  return `<form class="filters" method="get" action="${escapeHtml(path)}">${field("action", "Action")}${field("kind", "Kind")}${field("subject_id", "Subject ID")}${field("limit", "Limit")}<button type="submit">Filter</button></form>`
}

function auditEventsTable(events: readonly AdministrationEvent[]): string {
  if (events.length === 0) return '<p class="empty">No records</p>'
  const rows = events
    .map((event) => {
      const occurredAt = event.occurredAt.toISOString()
      const filters =
        event.filters === null
          ? "<p>—</p>"
          : `<pre class="payload">${escapeHtml(truncate(JSON.stringify(event.filters, null, 2)))}</pre>`
      return `<tr><td><time datetime="${escapeHtml(occurredAt)}">${escapeHtml(occurredAt)}</time></td><td>${escapeHtml(event.action)}</td><td>${escapeHtml(event.kind)}</td><td>${escapeHtml(event.subjectId ?? "")}</td><td>${escapeHtml(event.actor ?? "")}</td><td>${filters}</td></tr>`
    })
    .join("")
  return `<div class="table-wrap"><table><thead><tr><th>Time</th><th>Action</th><th>Kind</th><th>Subject</th><th>Actor</th><th>Filters</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function truncate(value: string): string {
  return value.length > 2_000 ? `${value.slice(0, 2_000)}…` : value
}

function redriveStatus(value: string | undefined): RedriveStatus | undefined {
  if (value === "running" || value === "completed" || value === "cancelled") return value
  return undefined
}

function redrivesFilter(path: string, search: URLSearchParams): string {
  const status = search.get("status") ?? ""
  return `<form class="filters" method="get" action="${escapeHtml(path)}"><input name="status" placeholder="Status" value="${escapeHtml(status)}"><button type="submit">Filter</button></form>`
}

function redrivesTable(tasks: readonly RedriveTask[]): string {
  if (tasks.length === 0) return '<p class="empty">No records</p>'
  const rows = tasks
    .map((task) => {
      const filters = `<pre class="payload">${escapeHtml(truncate(JSON.stringify(task.filters, null, 2)))}</pre>`
      const finished = task.finishedAt === null ? "—" : isoTime(task.finishedAt)
      return `<tr><td>${escapeHtml(task.id)}</td><td>${escapeHtml(task.kind)}</td><td>${escapeHtml(task.status)}</td><td>${escapeHtml(task.moved)}</td><td>${escapeHtml(task.remaining)}</td><td>${filters}</td><td>${isoTime(task.startedAt)}</td><td>${finished}</td></tr>`
    })
    .join("")
  return `<div class="table-wrap"><table><thead><tr><th>ID</th><th>Kind</th><th>Status</th><th>Moved</th><th>Remaining</th><th>Filters</th><th>Started</th><th>Finished</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function reconciliationFilter(path: string, search: URLSearchParams): string {
  const field = (name: string, placeholder: string) =>
    `<input name="${name}" placeholder="${placeholder}" value="${escapeHtml(search.get(name) ?? "")}">`
  return `<form class="filters" method="get" action="${escapeHtml(path)}">${field("view", "View")}${field("actor_type", "Actor type")}${field("quiet_for_ms", "Quiet for ms")}<button type="submit">Filter</button></form>`
}

function reconciliationTable(options: {
  instances: readonly ReconciliationInstance[]
  path: (path: string) => string
}): string {
  if (options.instances.length === 0) return '<p class="empty">No records</p>'
  const rows = options.instances
    .map(
      (instance) =>
        `<tr><td>${escapeHtml(instance.id)}</td><td><a href="${escapeHtml(options.path(`/instances/${instance.id}`))}">${escapeHtml(instance.actorType)}</a></td><td>${escapeHtml(instance.actorId)}</td><td>${escapeHtml(instance.stateVersion)}</td><td>${escapeHtml(instance.revision)}</td><td>${escapeHtml(instance.status)}</td><td>${isoTime(instance.createdAt)}</td><td>${isoTime(instance.updatedAt)}</td></tr>`,
    )
    .join("")
  return `<div class="table-wrap"><table><thead><tr><th>Instance</th><th>Actor type</th><th>Actor ID</th><th>State version</th><th>Revision</th><th>Status</th><th>Created</th><th>Updated</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function reconciliationNextLink(options: {
  path: string
  search: URLSearchParams
  cursor: string
}): string {
  const parameters = new URLSearchParams()
  for (const name of ["view", "actor_type", "quiet_for_ms", "limit"]) {
    const value = options.search.get(name)
    if (value !== null && value !== "") parameters.set(name, value)
  }
  parameters.set("cursor", options.cursor)
  return `<div class="pagination"><span><a class="button button-secondary" href="${escapeHtml(`${options.path}?${parameters.toString()}`)}">Next</a></span></div>`
}

function doctorReport(report: DoctorReport): string {
  const health = report.healthy ? "Healthy" : "Unhealthy"
  const rows = report.checks
    .map((check) => {
      const details =
        check.details === undefined
          ? "<p>—</p>"
          : `<pre class="payload">${escapeHtml(truncate(JSON.stringify(check.details, null, 2)))}</pre>`
      return `<tr><td>${escapeHtml(check.name)}</td><td>${escapeHtml(check.status)}</td><td>${escapeHtml(check.message)}</td><td>${details}</td></tr>`
    })
    .join("")
  const table = `<div class="table-wrap"><table><thead><tr><th>Check</th><th>Status</th><th>Message</th><th>Details</th></tr></thead><tbody>${rows}</tbody></table></div>`
  return `<p class="doctor-summary">Overall: ${escapeHtml(health)}</p>${table}`
}

function emptyStatistics(): DashboardStatistics {
  return {
    instances: { total: 0, paused: 0, activated: 0 },
    mailbox: { ready: 0, due: 0, claimed: 0, latency: 0 },
    effects: { pending: 0, processing: 0, completed: 0, dead: 0 },
    broadcasts: { pending: 0, processing: 0, delivered: 0, dead: 0 },
    reminders: { scheduled: 0, paused: 0, completed: 0, due: 0 },
    deadLetters: { total: 0 },
    processes: { running: 0, draining: 0, stopped: 0 },
    serverTime: new Date().toISOString(),
  }
}

function isoTime(value: Date): string {
  const iso = value.toISOString()
  return `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso)}</time>`
}

function nonEmpty(value: string | null): string | undefined {
  return value === null || value === "" ? undefined : value
}

function nonBlank(value: string | null): string | undefined {
  return value === null || value.trim() === "" ? undefined : value
}

function pageOptions(search: URLSearchParams): {
  page: string | null
  perPage: string | null
  status: string | null
  actorType: string | null
  actorId: string | null
} {
  return {
    page: search.get("page"),
    perPage: search.get("per_page"),
    status: search.get("status"),
    actorType: search.get("actor_type"),
    actorId: search.get("actor_id"),
  }
}

function contentSecurityPolicy(options: { library: DashboardChartLibrary; nonce: string }): string {
  const sources = ["'self'", `'nonce-${options.nonce}'`]
  if (options.library.url?.includes("//")) {
    try {
      sources.push(new URL(options.library.url).origin)
    } catch {}
  }
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "style-src 'self'",
    `script-src ${sources.join(" ")}`,
    "connect-src 'self'",
    "object-src 'none'",
  ].join("; ")
}

function internalContext(context: DashboardRouteContext): InternalDashboardRouteContext {
  return context as InternalDashboardRouteContext
}

function requiredParam(params: Readonly<Record<string, string>>, name: string): string {
  const value = params[name]
  if (!value) throw new TypeError(`missing route parameter ${name}`)
  return value
}

function jsonResponse(value: unknown): Response {
  return new Response(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "bigint" ? String(item) : item,
    ),
    {
      headers: {
        "cache-control": "private, no-store",
        "content-type": "application/json",
        "x-content-type-options": "nosniff",
      },
    },
  )
}

function textResponse(body: string, options: { status: number }): Response {
  return new Response(body, {
    status: options.status,
    headers: { "cache-control": "private, no-store", "content-type": "text/plain; charset=utf-8" },
  })
}

function assetResponse(body: string, contentType: string): Response {
  return new Response(body, {
    headers: {
      "cache-control": "private, max-age=86400",
      "content-type": contentType,
      "x-content-type-options": "nosniff",
    },
  })
}

function cascadeResponse(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "x-cascade": "pass" },
  })
}

function notFoundResponse(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 303, headers: { location } })
}

function methodNotAllowedResponse(): Response {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      allow: "GET, HEAD",
      "cache-control": "private, no-store",
      "content-type": "text/plain; charset=utf-8",
    },
  })
}

function text(value: unknown): string {
  if (value === null || value === undefined) return ""
  return String(value)
}
