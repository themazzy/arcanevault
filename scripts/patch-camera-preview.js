import fs from 'node:fs'
import path from 'node:path'

const targetPath = path.join(
  process.cwd(),
  'node_modules',
  '@capacitor-community',
  'camera-preview',
  'android',
  'src',
  'main',
  'java',
  'com',
  'ahm',
  'capacitor',
  'camera',
  'preview',
  'CameraPreview.java',
)

if (!fs.existsSync(targetPath)) {
  console.log('[patch-camera-preview] target not found, skipping')
  process.exit(0)
}

const source = fs.readFileSync(targetPath, 'utf8')
const needle = `                        if (fragment != null && fragment.toBack && fragment.frameContainerLayout != null) {
                            fragment.frameContainerLayout.dispatchTouchEvent(event);
                        }`
const replacement = `                        if (
                            fragment != null &&
                            fragment.toBack &&
                            fragment.frameContainerLayout != null &&
                            event.getPointerCount() > 1
                        ) {
                            fragment.frameContainerLayout.dispatchTouchEvent(event);
                        }`

if (source.includes(needle)) {
  fs.writeFileSync(targetPath, source.replace(needle, replacement))
  console.log('[patch-camera-preview] applied Android touch relay patch')
} else if (!source.includes('event.getPointerCount() > 1')) {
  console.warn('[patch-camera-preview] expected source snippet not found, skipping touch patch')
}

// CameraX releases the device asynchronously. A legacy Camera.open failure
// in Fragment.onResume otherwise kills the whole activity before JS can
// retry. Report it through the pending start call and let JS clean up.
const activityPath = path.join(path.dirname(targetPath), 'CameraActivity.java')
const activity = fs.readFileSync(activityPath, 'utf8')
const preview = fs.readFileSync(targetPath, 'utf8')
if (!activity.includes('onCameraOpenFailed')) {
  const opening = '        mCamera = Camera.open(defaultCameraId);'
  const started = '    public void onCameraStarted() {'
  if (!activity.includes(opening) || !activity.includes('void onCameraStarted();') || !preview.includes(started)) {
    throw new Error('Review camera-preview camera-open guard after Android dependency change')
  }
  fs.writeFileSync(activityPath, activity
    .replace('void onCameraStarted();', 'void onCameraStarted();\n        void onCameraOpenFailed();')
    .replace(opening, `        try {
            mCamera = Camera.open(defaultCameraId);
        } catch (RuntimeException unavailable) {
            eventListener.onCameraOpenFailed();
            return;
        }`))
  fs.writeFileSync(targetPath, preview.replace(started, `    public void onCameraOpenFailed() {
        PluginCall pending = bridge.getSavedCall(cameraStartCallbackId);
        if (pending != null) {
            pending.reject("Rear camera busy", "CAMERA_BUSY");
            bridge.releaseCall(pending);
        }
    }

    @Override
${started}`))
}
