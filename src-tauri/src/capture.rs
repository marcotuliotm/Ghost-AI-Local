//! Native audio capture, replacing what Chromium did for the Electron app:
//! - microphone: CoreAudio (WASAPI/ALSA elsewhere) through `cpal`;
//! - system audio (macOS 13+): ScreenCaptureKit, the same API Chromium used
//!   for `getDisplayMedia({ audio: 'loopback' })`, called directly. It needs
//!   the Screen Recording permission.
//!
//! Both deliver 16 kHz mono blocks to a callback, tagged with their channel.
//! A capture runs on its own thread, which owns the native streams (they
//! aren't all `Send`) until `stop()`.

use std::sync::mpsc;
use std::sync::Arc;
use std::thread::JoinHandle;

use serde::Deserialize;

use crate::listen::Channel;
use crate::whisper::resample_to_16k;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Mic,
    System,
    Both,
}

pub type AudioSink = Arc<dyn Fn(Channel, Vec<f32>) + Send + Sync>;
pub type ErrorSink = Arc<dyn Fn(String) + Send + Sync>;

pub struct Capture {
    stop: mpsc::Sender<()>,
    thread: Option<JoinHandle<()>>,
}

impl Capture {
    /// Starts the streams for `source`; returns once they are running (or
    /// with the first error).
    pub fn start(source: Source, on_audio: AudioSink, on_error: ErrorSink) -> Result<Self, String> {
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let thread = std::thread::Builder::new()
            .name("capture".into())
            .spawn(move || {
                let mut keep: Vec<Box<dyn std::any::Any>> = Vec::new();
                let result = (|| -> Result<(), String> {
                    if matches!(source, Source::Mic | Source::Both) {
                        keep.push(mic::start(on_audio.clone(), on_error.clone())?);
                    }
                    if matches!(source, Source::System | Source::Both) {
                        keep.push(system::start(on_audio.clone(), on_error.clone())?);
                    }
                    Ok(())
                })();
                let ok = result.is_ok();
                let _ = ready_tx.send(result);
                if ok {
                    let _ = stop_rx.recv();
                }
                // dropping `keep` stops the streams (system audio stops explicitly in Drop)
                drop(keep);
            })
            .map_err(|e| e.to_string())?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self { stop: stop_tx, thread: Some(thread) }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => Err("Audio capture thread ended unexpectedly".into()),
        }
    }

    /// Stop without waiting: a dead stream may never finish closing, so it
    /// is released on a background thread.
    pub fn abandon(mut self) {
        let _ = self.stop.send(());
        if let Some(t) = self.thread.take() {
            std::thread::spawn(move || {
                let _ = t.join();
            });
        }
    }

    pub fn stop(mut self) {
        let _ = self.stop.send(());
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Interleaved frames → mono (average of the channels)
fn to_mono(data: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return data.to_vec();
    }
    data.chunks(channels).map(|f| f.iter().sum::<f32>() / channels as f32).collect()
}

mod mic {
    use super::*;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SampleFormat};

    pub fn start(on_audio: AudioSink, on_error: ErrorSink) -> Result<Box<dyn std::any::Any>, String> {
        let host = cpal::default_host();
        let device = host.default_input_device().ok_or("No microphone found")?;
        let config = device
            .default_input_config()
            .map_err(|e| format!("Microphone unavailable: {e}"))?;
        let rate: u32 = config.sample_rate().into();
        let channels = config.channels() as usize;
        let err_fn = move |e: cpal::Error| on_error(format!("Microphone: {e}"));

        fn build<T>(
            device: &cpal::Device,
            config: cpal::StreamConfig,
            rate: u32,
            channels: usize,
            on_audio: AudioSink,
            err_fn: impl FnMut(cpal::Error) + Send + 'static,
        ) -> Result<cpal::Stream, cpal::Error>
        where
            T: cpal::SizedSample,
            f32: FromSample<T>,
        {
            device.build_input_stream(
                config,
                move |data: &[T], _: &cpal::InputCallbackInfo| {
                    let f: Vec<f32> = data.iter().map(|s| s.to_sample::<f32>()).collect();
                    on_audio(Channel::Mic, resample_to_16k(&to_mono(&f, channels), rate));
                },
                err_fn,
                None,
            )
        }

        let stream_config: cpal::StreamConfig = config.clone().into();
        let stream = match config.sample_format() {
            SampleFormat::F32 => build::<f32>(&device, stream_config, rate, channels, on_audio, err_fn),
            SampleFormat::I16 => build::<i16>(&device, stream_config, rate, channels, on_audio, err_fn),
            SampleFormat::I32 => build::<i32>(&device, stream_config, rate, channels, on_audio, err_fn),
            SampleFormat::U16 => build::<u16>(&device, stream_config, rate, channels, on_audio, err_fn),
            other => return Err(format!("Unsupported microphone format {other}")),
        }
        .map_err(|e| format!("Microphone unavailable (check the Microphone permission): {e}"))?;
        stream.play().map_err(|e| format!("Microphone: {e}"))?;
        Ok(Box::new(stream))
    }
}

#[cfg(target_os = "macos")]
mod system {
    use super::*;
    use screencapturekit::prelude::*;

    const RATE: i32 = 48_000;

    struct AudioHandler {
        on_audio: AudioSink,
    }

    impl SCStreamOutputTrait for AudioHandler {
        fn did_output_sample_buffer(&self, sample: CMSampleBuffer, of_type: SCStreamOutputType) {
            if of_type != SCStreamOutputType::Audio {
                return;
            }
            let (rate, channels) = sample
                .format_description()
                .map(|f| {
                    (
                        f.audio_sample_rate().unwrap_or(RATE as f64) as u32,
                        f.audio_channel_count().unwrap_or(1) as usize,
                    )
                })
                .unwrap_or((RATE as u32, 1));
            let Ok(list) = sample.audio_buffer_list() else { return };
            // ScreenCaptureKit delivers Float32, usually one buffer per channel
            // (non-interleaved); a single buffer may hold interleaved channels.
            let buffers: Vec<Vec<f32>> = (0..list.num_buffers())
                .filter_map(|i| list.get(i))
                .map(|b| {
                    b.data()
                        .chunks_exact(4)
                        .map(|c| f32::from_ne_bytes([c[0], c[1], c[2], c[3]]))
                        .collect()
                })
                .collect();
            let mono = match buffers.len() {
                0 => return,
                1 => to_mono(&buffers[0], channels),
                n => {
                    let len = buffers.iter().map(|b| b.len()).min().unwrap_or(0);
                    (0..len).map(|i| buffers.iter().map(|b| b[i]).sum::<f32>() / n as f32).collect()
                }
            };
            (self.on_audio)(Channel::System, resample_to_16k(&mono, rate));
        }
    }

    /// Video frames are required by ScreenCaptureKit; we ask for the smallest,
    /// least frequent ones and ignore them.
    struct IgnoreVideo;
    impl SCStreamOutputTrait for IgnoreVideo {
        fn did_output_sample_buffer(&self, _: CMSampleBuffer, _: SCStreamOutputType) {}
    }

    struct Running(SCStream);
    impl Drop for Running {
        fn drop(&mut self) {
            let _ = self.0.stop_capture();
        }
    }

    pub fn start(on_audio: AudioSink, on_error: ErrorSink) -> Result<Box<dyn std::any::Any>, String> {
        let content = SCShareableContent::get().map_err(|e| {
            format!("System audio needs the Screen Recording permission (System Settings > Privacy & Security): {e}")
        })?;
        let display = content.displays().into_iter().next().ok_or("No display found")?;
        let filter = SCContentFilter::create()
            .with_display(&display)
            .with_excluding_windows(&[])
            .build()
            .map_err(|e| e.to_string())?;
        let config = SCStreamConfiguration::new()
            .with_width(2)
            .with_height(2)
            .with_minimum_frame_interval(&CMTime::new(1, 1))
            .with_captures_audio(true)
            .with_excludes_current_process_audio(true)
            .with_sample_rate(RATE)
            .with_channel_count(1);
        let errors = on_error.clone();
        let delegate = screencapturekit::stream::delegate_trait::StreamCallbacks::new()
            .on_error(move |e| errors(format!("System audio stopped: {e}")));
        let mut stream = SCStream::new_with_delegate(&filter, &config, delegate).map_err(|e| e.to_string())?;
        stream.add_output_handler(IgnoreVideo, SCStreamOutputType::Screen).map_err(|e| e.to_string())?;
        stream
            .add_output_handler(AudioHandler { on_audio }, SCStreamOutputType::Audio)
            .map_err(|e| e.to_string())?;
        stream.start_capture().map_err(|e| {
            format!("System audio could not start (check the Screen Recording permission): {e}")
        })?;
        Ok(Box::new(Running(stream)))
    }
}

#[cfg(not(target_os = "macos"))]
mod system {
    use super::*;

    pub fn start(_on_audio: AudioSink, _on_error: ErrorSink) -> Result<Box<dyn std::any::Any>, String> {
        Err("System audio capture is only implemented on macOS (ScreenCaptureKit)".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interleaved_stereo_to_mono() {
        assert_eq!(to_mono(&[1.0, 3.0, -1.0, 1.0], 2), vec![2.0, 0.0]);
        assert_eq!(to_mono(&[0.5, 0.25], 1), vec![0.5, 0.25]);
    }
}
