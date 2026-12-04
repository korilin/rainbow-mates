export const DEFAULT_THREAD_GROUP = 'default'
export const DIRECT_THREAD_GROUP = 'direct'
export const isBuiltinThreadGroup = id => [DEFAULT_THREAD_GROUP, DIRECT_THREAD_GROUP].includes(id)
