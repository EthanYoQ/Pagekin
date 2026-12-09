interface Dispatcher {
  dispatch(options: object, handler: object): boolean
}

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1')

const waitForSlowModels: Dispatcher = {
  dispatch: (options, handler) => (globalThis as unknown as Record<symbol, Dispatcher>)[GLOBAL_DISPATCHER]
    .dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler),
}

export function modelFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, dispatcher: waitForSlowModels } as RequestInit)
}
