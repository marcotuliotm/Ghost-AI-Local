#!/usr/bin/env node
// Builds llama.cpp's llama-server for the built-in engine and puts it in
// vendor/llama-server/ (bundled into the app by electron-builder's
// extraResources; also found by `npm run dev`).
//
// Pinned to a llama.cpp release tag. Needs git, cmake and a C++ compiler
// (macOS: Xcode Command Line Tools + `brew install cmake`). Built without
// HTTPS support, so the server can't download anything: Ghost AI downloads
// the models itself, from huggingface.co only.
//
//   npm run llama-server            build if missing or the tag changed
//   npm run llama-server -- --force rebuild
//   npm run llama-server -- --native  optimize for this machine's CPU (not for distribution)

import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const LLAMA_CPP_TAG = 'v1.1.1'
const REPO = 'https://github.com/ggml-org/llama.cpp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'vendor', 'llama-server')
const srcDir = path.join(root, 'vendor', 'llama.cpp-src')
const binary = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
const stampFile = path.join(outDir, 'VERSION')
const force = process.argv.includes('--force')
const native = process.argv.includes('--native')

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })

const stamp = `${LLAMA_CPP_TAG} ${process.platform}-${process.arch}${native ? ' native' : ''}\n`
if (!force && fs.existsSync(path.join(outDir, binary)) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp) {
  console.log(`llama-server ${LLAMA_CPP_TAG} is already built: ${path.join(outDir, binary)}`)
  process.exit(0)
}

// Source at the pinned tag
const currentTag = () => {
  try {
    return execFileSync('git', ['describe', '--tags', '--exact-match'], { cwd: srcDir }).toString().trim()
  } catch {
    return null
  }
}
if (currentTag() !== LLAMA_CPP_TAG) {
  fs.rmSync(srcDir, { recursive: true, force: true })
  run('git', ['clone', '--depth', '1', '--branch', LLAMA_CPP_TAG, REPO, srcDir])
}

const options = [
  '-DCMAKE_BUILD_TYPE=Release',
  // One self-contained binary
  '-DBUILD_SHARED_LIBS=OFF',
  // No HTTPS: the server can't download models or a web UI
  '-DLLAMA_OPENSSL=OFF',
  '-DLLAMA_USE_PREBUILT_UI=OFF',
  '-DLLAMA_BUILD_UI=OFF',
  '-DLLAMA_CONNECT=OFF',
  '-DLLAMA_BUILD_TESTS=OFF',
  '-DLLAMA_BUILD_EXAMPLES=OFF',
  `-DGGML_NATIVE=${native ? 'ON' : 'OFF'}`,
]
if (process.platform === 'darwin') {
  // Metal (Apple Silicon GPU) with its shaders inside the binary
  options.push('-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON')
} else if (!native && process.arch === 'x64') {
  // Portable x64 build that still uses the vector units of any CPU from ~2013 on
  options.push('-DGGML_AVX=ON', '-DGGML_AVX2=ON', '-DGGML_FMA=ON', '-DGGML_F16C=ON')
}

const buildDir = path.join(srcDir, 'build-ghost')
run('cmake', ['-S', srcDir, '-B', buildDir, ...options])
run('cmake', ['--build', buildDir, '--config', 'Release', '--target', 'llama-server', '-j', String(Math.max(1, os.cpus().length))])

const candidates = [path.join(buildDir, 'bin', binary), path.join(buildDir, 'bin', 'Release', binary)]
const built = candidates.find(p => fs.existsSync(p))
if (!built) throw new Error(`llama-server was not built (looked in ${candidates.join(', ')})`)

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })
fs.copyFileSync(built, path.join(outDir, binary))
fs.chmodSync(path.join(outDir, binary), 0o755)
// llama.cpp is MIT-licensed: ship its notice with the binary
fs.copyFileSync(path.join(srcDir, 'LICENSE'), path.join(outDir, 'LICENSE-llama.cpp'))
fs.writeFileSync(stampFile, stamp)
console.log(`Built llama-server ${LLAMA_CPP_TAG}: ${path.join(outDir, binary)}`)
