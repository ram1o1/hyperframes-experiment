const puppeteer = require('puppeteer');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Helper function: Handles rendering a specific chunk of frames in its OWN browser
async function renderChunk(options, extractedData, startFrame, endFrame, chunkName) {
  // Launch a dedicated browser for this specific worker to guarantee hardware parallelism
  const browser = await puppeteer.launch({ 
    headless: "new",
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    protocolTimeout: 0,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--allow-file-access-from-files', '--disable-dev-shm-usage', '--js-flags="--max-old-space-size=4096"']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: options.width, height: options.height, deviceScaleFactor: 1 });
  
  const fileUrl = `file://${options.htmlPath.replace(/\\/g, '/')}`;
  await page.goto(fileUrl, { waitUntil: 'networkidle0' });

  const outputFilePath = path.join(options.outputDir, chunkName);
  
  // CRITICAL FIX: Ignore stdout and stderr to prevent buffer deadlocks in Docker
  const ffmpeg = spawn('ffmpeg', [
    '-y', '-f', 'image2pipe', '-vcodec', 'png', '-r', `${options.fps}`,
    '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outputFilePath
  ], {
    stdio: ['pipe', 'ignore', 'ignore'] 
  });

  const totalChunkFrames = endFrame - startFrame + 1;
  let currentChunkFrame = 0;

  for (let frame = startFrame; frame <= endFrame; frame++) {
    const time = frame / options.fps;
    
    await page.evaluate(async (t, id, mapVar) => {
      window.__timelines[id].seek(t, false);
      await new Promise(requestAnimationFrame);
      
      if (mapVar && window[mapVar]) {
        await new Promise(resolve => {
          const mapObj = window[mapVar];
          if (mapObj.isStyleLoaded() && mapObj.areTilesLoaded()) {
            resolve();
          } else {
            const timeout = setTimeout(resolve, 5000); 
            mapObj.once('idle', () => { clearTimeout(timeout); resolve(); });
          }
        });
      }
      await new Promise(r => setTimeout(r, 200));
    }, time, extractedData.id, extractedData.mapVar);
    
    const buffer = await page.screenshot({ type: 'png' });
    
    // Stream backpressure handling
    const canWrite = ffmpeg.stdin.write(buffer);
    if (!canWrite) {
      await new Promise(resolve => ffmpeg.stdin.once('drain', resolve));
    }
    
    currentChunkFrame++;
    // Log progress for this specific worker
    if (currentChunkFrame % 10 === 0 || currentChunkFrame === totalChunkFrames) {
      console.log(`[${chunkName}] Rendering frame ${currentChunkFrame}/${totalChunkFrames}`);
    }
  }

  ffmpeg.stdin.end();

  // Safety listeners to ensure the promise always resolves
  await new Promise(resolve => {
    ffmpeg.on('close', resolve);
    ffmpeg.on('exit', resolve);
    ffmpeg.on('error', (err) => {
      console.error(`[${chunkName}] FFmpeg Error:`, err);
      resolve();
    });
  });

  await browser.close(); // Close the dedicated browser
  console.log(`✅ [${chunkName}] Finished rendering!`);
  return outputFilePath;
}

async function renderAnimation(config) {
  const options = {
    htmlPath: path.resolve(__dirname, 'index.html'),
    width: 1080,
    height: 1920,
    fps: 30,
    outputDir: path.join(__dirname, 'renders'),
    outputFile: 'auto_render.mp4',
    ...config
  };

  console.log("Starting auto-detect render engine...");

  // Launch a temporary browser just to extract the timeline data
  const setupBrowser = await puppeteer.launch({ 
    headless: "new",
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--allow-file-access-from-files', '--disable-dev-shm-usage']
  });

  const setupPage = await setupBrowser.newPage();
  const fileUrl = `file://${options.htmlPath.replace(/\\/g, '/')}`;
  await setupPage.goto(fileUrl, { waitUntil: 'networkidle0' });

  console.log("Scanning HTML for timeline data...");
  await setupPage.waitForFunction(() => {
    return window.__timelines && Object.keys(window.__timelines).length > 0;
  }, { timeout: 60000 });

  const extractedData = await setupPage.evaluate(() => {
    const detectedId = Object.keys(window.__timelines)[0];
    const duration = window.__timelines[detectedId].duration();
    
    let detectedMapVar = null;
    if (window.mapBase) detectedMapVar = 'mapBase';
    else if (window.map) detectedMapVar = 'map';

    return { id: detectedId, duration: duration, mapVar: detectedMapVar };
  });

  const totalFrames = Math.ceil(extractedData.duration * options.fps);
  await setupBrowser.close(); // Close setup browser

  console.log(`\n✅ Data extracted from HTML:`);
  console.log(`- Timeline ID: "${extractedData.id}"`);
  console.log(`- Duration: ${extractedData.duration}s`);
  console.log(`- Total Frames: ${totalFrames}\n`);

  if (!fs.existsSync(options.outputDir)) fs.mkdirSync(options.outputDir, { recursive: true });

  // Define split for 2 workers
  const midFrame = Math.floor(totalFrames / 2);
  
  console.log("🚀 Launching 2 simultaneous render workers (Separate Chrome Instances)...\n");

  // Run both workers at the exact same time with their own browsers
  const [part1Path, part2Path] = await Promise.all([
    renderChunk(options, extractedData, 0, midFrame, 'part1.mp4'),
    renderChunk(options, extractedData, midFrame + 1, totalFrames, 'part2.mp4')
  ]);

  console.log("\nStitching video parts together losslessly...");

  // Create a text file telling FFmpeg how to stitch them
  const concatFilePath = path.join(options.outputDir, 'concat_list.txt');
  fs.writeFileSync(concatFilePath, `file 'part1.mp4'\nfile 'part2.mp4'`);

  const finalOutputPath = path.join(options.outputDir, options.outputFile);

  // Run FFmpeg one last time to stitch them (this takes seconds, no re-encoding)
  const stitcher = spawn('ffmpeg', [
    '-y', '-f', 'concat', '-safe', '0', '-i', concatFilePath, '-c', 'copy', finalOutputPath
  ], {
    stdio: ['pipe', 'inherit', 'inherit'] // We can let the stitcher output log to console if we want
  });

  await new Promise(resolve => stitcher.on('close', resolve));

  // Cleanup temporary files
  fs.unlinkSync(part1Path);
  fs.unlinkSync(part2Path);
  fs.unlinkSync(concatFilePath);

  console.log(`\n🎉 Final Render complete! Saved as ${finalOutputPath}`);
}

renderAnimation({
  htmlPath: path.resolve(__dirname, 'index.html')
});