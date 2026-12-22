import fs from 'node:fs';
import path from 'node:path';

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

  const srcPath = path.join(botDir, 'PREDICTED.json');
  const destPath = path.join(outputDir, 'PREDICTED.json');

  try {
    if (!fs.existsSync(srcPath)) {
      console.error(`[Error] Source PREDICTED.json does not exist at ${srcPath}`);
      process.exit(1);
    }

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    fs.copyFileSync(srcPath, destPath);
    console.log(`[main.ts] Successfully copied PREDICTED.json from ${srcPath} to ${destPath}`);
  } catch (err) {
    console.error(`[Error] Failed to copy PREDICTED.json: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

main();
