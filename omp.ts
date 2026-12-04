import * as host from "@oh-my-pi/pi-coding-agent";

export default async function voice(omp: host.ExtensionAPI): Promise<void> {
  // Loading the legacy editor module on composer-based hosts fails before registration.
  if (!("CustomEditor" in host)) {
    const { installComposerVoice } = await import("./src/omp-composer.ts");
    installComposerVoice(omp as unknown as Parameters<typeof installComposerVoice>[0]);
  } else {
    const { default: installEditorVoice } = await import("./src/omp-legacy.ts");
    installEditorVoice(omp);
  }
}
