// Test only: AI SDK provider carrier imported by OpenCode (no npm in the workerd profile).
// Its models are never used: the test plugin's `language` hook replaces them.
export function createCarrier() {
  return {
    languageModel: () => {
      throw new Error('the carrier has no models: the language hook gives the model');
    },
  };
}
