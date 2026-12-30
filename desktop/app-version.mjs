import metadata from '../package.json' with { type: 'json' }

export const displayVersion = metadata.rainbowVersion || metadata.version + '.000'
