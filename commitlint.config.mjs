import noAiAttribution from './scripts/commitlint-no-ai-attribution.cjs'

export default {
  extends: ['@commitlint/config-conventional'],
  // The narrow profile: this repository's subject matter names AI products.
  plugins: [noAiAttribution.build('narrow')],
  rules: { 'no-ai-attribution': [2, 'always'] }
}
