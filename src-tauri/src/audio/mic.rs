use crate::error::{AppError, AudioErrorCode};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, SampleFormat, StreamConfig};
use hound::{WavSpec, WavWriter};
use std::io::{Seek, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

/// Maximum recording duration: 4 hours in seconds.
pub(crate) const MAX_RECORDING_DURATION_SECS: u64 = 4 * 60 * 60;

/// How much audio may be missing from the WAV header if the process is killed.
const FLUSH_INTERVAL_SECS: u64 = 5;

/// Level reported while nothing audible has been captured.
const SILENCE_DB: f32 = -60.0;

/// Why a capture stopped producing usable audio before anyone asked it to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureFailure {
    /// The audio backend reported an error, e.g. the device was unplugged.
    Stream(String),
    /// The WAV file could not be written, e.g. the disk is full.
    Write(String),
    /// The maximum recording length was reached.
    LimitReached,
}

impl std::fmt::Display for CaptureFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CaptureFailure::Stream(detail) => {
                write!(f, "The audio device stopped working: {detail}")
            }
            CaptureFailure::Write(detail) => {
                write!(f, "The audio could not be written to disk: {detail}")
            }
            CaptureFailure::LimitReached => {
                write!(f, "The maximum recording length was reached")
            }
        }
    }
}

/// Failure state shared between the audio thread and the recording manager.
/// The first failure wins: later ones are consequences of it.
#[derive(Clone, Default)]
pub struct FailureState(Arc<Mutex<Option<CaptureFailure>>>);

impl FailureState {
    pub fn report(&self, failure: CaptureFailure) {
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if state.is_none() {
            tracing::error!(%failure, "audio capture failed");
            *state = Some(failure);
        }
    }

    pub fn get(&self) -> Option<CaptureFailure> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// Most samples one recording may hold: the duration cap, or less when the
/// 32-bit sizes in a WAV header would overflow first. Always whole frames.
fn max_samples(sample_rate: u32, channels: u16) -> u64 {
    const HEADER_ALLOWANCE: u64 = 1024;
    let channels = u64::from(channels.max(1));
    let by_duration = MAX_RECORDING_DURATION_SECS * u64::from(sample_rate) * channels;
    let by_file_size = (u64::from(u32::MAX) - HEADER_ALLOWANCE) / 2;
    let limit = by_duration.min(by_file_size);
    limit - limit % channels
}

/// Writes 16-bit samples to a WAV file, independent of the audio backend.
struct WavSink<W: Write + Seek> {
    writer: Mutex<Option<WavWriter<W>>>,
    samples: AtomicU64,
    unflushed: AtomicU64,
    max_samples: u64,
    flush_every: u64,
    channels: u64,
    failure: FailureState,
}

impl<W: Write + Seek> WavSink<W> {
    fn new(writer: WavWriter<W>, max_samples: u64) -> Self {
        let spec = writer.spec();
        Self {
            writer: Mutex::new(Some(writer)),
            samples: AtomicU64::new(0),
            unflushed: AtomicU64::new(0),
            max_samples,
            flush_every: FLUSH_INTERVAL_SECS
                * u64::from(spec.sample_rate)
                * u64::from(spec.channels),
            channels: u64::from(spec.channels.max(1)),
            failure: FailureState::default(),
        }
    }

    fn samples(&self) -> u64 {
        self.samples.load(Ordering::Relaxed)
    }

    /// Append samples. After a failure nothing more is written, so the sample
    /// count (and the timer shown to the user) stops at what is really saved.
    fn write(&self, samples: impl Iterator<Item = i16>) {
        let mut guard = self.writer.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(writer) = guard.as_mut() else { return };
        if self.failure.get().is_some() {
            return;
        }

        let before = self.samples();
        let mut count = before;
        for sample in samples {
            if count >= self.max_samples {
                self.failure.report(CaptureFailure::LimitReached);
                break;
            }
            if let Err(error) = writer.write_sample(sample) {
                self.failure
                    .report(CaptureFailure::Write(error.to_string()));
                break;
            }
            count += 1;
        }
        self.samples.store(count, Ordering::Relaxed);

        let unflushed = self.unflushed.load(Ordering::Relaxed) + (count - before);
        self.unflushed.store(unflushed, Ordering::Relaxed);
        if unflushed >= self.flush_every {
            self.flush_writer(writer);
        }
    }

    /// Bring the file on disk up to date, header included, so that it stays
    /// readable if the process dies.
    fn flush(&self) {
        let mut guard = self.writer.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(writer) = guard.as_mut() {
            self.flush_writer(writer);
        }
    }

    fn flush_writer(&self, writer: &mut WavWriter<W>) {
        // hound leaves the write position inside the header when it is asked to
        // flush half a frame, so only flush on a frame boundary.
        if self.failure.get().is_some() || !self.samples().is_multiple_of(self.channels) {
            return;
        }
        match writer.flush() {
            Ok(()) => self.unflushed.store(0, Ordering::Relaxed),
            Err(error) => self
                .failure
                .report(CaptureFailure::Write(error.to_string())),
        }
    }

    /// Finalize the file. Does nothing when it was finalized before.
    fn finish(&self) -> Result<(), AppError> {
        let writer = self
            .writer
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        match writer {
            Some(writer) => writer.finalize().map_err(|e| AppError::AudioError {
                code: AudioErrorCode::CaptureFailure,
                message: format!("Failed to finalize WAV file: {}", e),
            }),
            None => Ok(()),
        }
    }
}

/// State shared with the audio callback.
struct CaptureShared {
    is_recording: AtomicBool,
    is_paused: AtomicBool,
    level_db: AtomicU32,
    sink: WavSink<std::io::BufWriter<std::fs::File>>,
}

impl CaptureShared {
    /// Handle one buffer from the device. `to_unit` maps a sample to -1.0..=1.0.
    fn on_data<T: Copy>(&self, data: &[T], to_unit: fn(T) -> f64, to_i16: fn(T) -> i16) {
        if !self.is_recording.load(Ordering::Relaxed) || self.is_paused.load(Ordering::Relaxed) {
            return;
        }
        let level = level_db(data.iter().map(|&s| to_unit(s)));
        self.level_db.store(level.to_bits(), Ordering::Relaxed);
        self.sink.write(data.iter().map(|&s| to_i16(s)));
    }
}

/// RMS level in dBFS, never below the silence floor.
fn level_db(samples: impl ExactSizeIterator<Item = f64>) -> f32 {
    let len = samples.len();
    if len == 0 {
        return SILENCE_DB;
    }
    let sum: f64 = samples.map(|s| s * s).sum();
    let rms = (sum / len as f64).sqrt() as f32;
    if rms > 0.0 {
        (20.0 * rms.log10()).max(SILENCE_DB)
    } else {
        SILENCE_DB
    }
}

/// Stop and release a capture stream.
///
/// Dropping is not enough on macOS: for a device picked by the user, cpal keeps
/// a second reference to the stream inside its disconnect listener, so the
/// microphone stays open until the stream is paused.
fn release_stream<S: StreamTrait>(stream: &mut Option<S>) {
    if let Some(stream) = stream.take() {
        if let Err(error) = stream.pause() {
            tracing::debug!(%error, "capture stream could not be paused before release");
        }
        drop(stream);
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub is_input: bool,
}

pub fn list_input_devices() -> Result<Vec<AudioDeviceInfo>, AppError> {
    let host = cpal::default_host();
    let default_name = host
        .default_input_device()
        .and_then(|d| d.name().ok())
        .unwrap_or_default();

    let devices: Vec<Device> = host
        .input_devices()
        .map_err(|e| AppError::AudioError {
            code: AudioErrorCode::DeviceNotFound,
            message: format!("Failed to enumerate input devices: {}", e),
        })?
        .collect();
    let names = device_names(&devices);

    Ok(device_ids(&names)
        .into_iter()
        .zip(names)
        .map(|(id, name)| AudioDeviceInfo {
            id,
            is_default: name == default_name,
            name,
            is_input: true,
        })
        .collect())
}

/// Open the device with this id, or the default device when no id is given.
/// A selected device that is missing is an error: silently recording from
/// another microphone would lose the audio the user meant to capture.
pub fn get_device_by_id(device_id: Option<&str>) -> Result<Device, AppError> {
    let host = cpal::default_host();

    if let Some(id) = device_id.filter(|id| !id.is_empty()) {
        let mut devices: Vec<Device> = host
            .input_devices()
            .map_err(|e| AppError::AudioError {
                code: AudioErrorCode::DeviceNotFound,
                message: format!("Failed to enumerate devices: {}", e),
            })?
            .collect();
        let index = find_device(&device_names(&devices), id)?;
        tracing::info!(target = "audio.pcm", "mic: selected device '{}'", id);
        return Ok(devices.swap_remove(index));
    }

    let device = host.default_input_device().ok_or(AppError::AudioError {
        code: AudioErrorCode::DeviceNotFound,
        message: "No default input device available".into(),
    })?;
    let name = device.name().unwrap_or_else(|_| "<unknown>".into());
    tracing::info!(
        target = "audio.pcm",
        "mic: selected default input device '{}'",
        name
    );
    Ok(device)
}

/// Stable ids for a list of device names: the name itself, with an occurrence
/// counter when several devices share it. Unlike a list index, such an id keeps
/// pointing at the same device when another one is plugged in or removed.
fn device_ids(names: &[String]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::with_capacity(names.len());
    for name in names {
        let mut id = name.clone();
        let mut occurrence = 1;
        while ids.contains(&id) {
            occurrence += 1;
            id = format!("{name} #{occurrence}");
        }
        ids.push(id);
    }
    ids
}

/// Position of the device with this id in the current device list.
fn find_device(names: &[String], id: &str) -> Result<usize, AppError> {
    device_ids(names)
        .iter()
        .position(|candidate| candidate == id)
        .ok_or_else(|| AppError::AudioError {
            code: AudioErrorCode::DeviceNotFound,
            message: format!(
                "The selected input device '{id}' was not found. Reconnect it or choose another device."
            ),
        })
}

fn device_names(devices: &[Device]) -> Vec<String> {
    devices
        .iter()
        .enumerate()
        .map(|(idx, device)| device.name().unwrap_or_else(|_| format!("Device {}", idx)))
        .collect()
}

/// Records one microphone to a WAV file.
pub struct MicRecorder {
    stream: Option<cpal::Stream>,
    shared: Arc<CaptureShared>,
    sample_rate: u32,
    channels: u16,
    output_path: PathBuf,
}

impl MicRecorder {
    pub fn new(device: &Device, output_path: PathBuf) -> Result<Self, AppError> {
        let config = device
            .default_input_config()
            .map_err(|e| AppError::AudioError {
                code: AudioErrorCode::CaptureFailure,
                message: format!("Failed to get default input config: {}", e),
            })?;

        let sample_rate = config.sample_rate().0;
        let channels = config.channels();
        let name = device.name().unwrap_or_else(|_| "<unknown>".into());
        tracing::info!(
            target = "audio.pcm",
            "mic: using device '{}' (sample_rate={}, channels={}, sample_format={:?})",
            name,
            sample_rate,
            channels,
            config.sample_format()
        );

        let spec = WavSpec {
            channels,
            sample_rate,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };

        let writer = WavWriter::create(&output_path, spec).map_err(|e| AppError::AudioError {
            code: AudioErrorCode::CaptureFailure,
            message: format!("Failed to create WAV file: {}", e),
        })?;

        let shared = Arc::new(CaptureShared {
            is_recording: AtomicBool::new(false),
            is_paused: AtomicBool::new(false),
            level_db: AtomicU32::new(SILENCE_DB.to_bits()),
            sink: WavSink::new(writer, max_samples(sample_rate, channels)),
        });

        let stream_config: StreamConfig = config.clone().into();
        let callback = Arc::clone(&shared);
        let failure = shared.sink.failure.clone();
        let err_fn = move |err: cpal::StreamError| {
            failure.report(CaptureFailure::Stream(err.to_string()));
        };

        let stream = match config.sample_format() {
            SampleFormat::I16 => device.build_input_stream(
                &stream_config,
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    callback.on_data(data, |s| f64::from(s) / f64::from(i16::MAX), |s| s);
                },
                err_fn,
                None,
            ),
            SampleFormat::F32 => device.build_input_stream(
                &stream_config,
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    callback.on_data(data, f64::from, |s| {
                        (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16
                    });
                },
                err_fn,
                None,
            ),
            format => {
                return Err(AppError::AudioError {
                    code: AudioErrorCode::UnsupportedFormat,
                    message: format!("Unsupported sample format: {:?}", format),
                });
            }
        }
        .map_err(|e| AppError::AudioError {
            code: AudioErrorCode::CaptureFailure,
            message: format!("Failed to build input stream: {}", e),
        })?;

        Ok(Self {
            stream: Some(stream),
            shared,
            sample_rate,
            channels,
            output_path,
        })
    }

    pub fn start(&self) -> Result<(), AppError> {
        self.shared.is_recording.store(true, Ordering::Relaxed);
        if let Some(ref stream) = self.stream {
            stream.play().map_err(|e| AppError::AudioError {
                code: AudioErrorCode::CaptureFailure,
                message: format!("Failed to start recording: {}", e),
            })?;
        }
        Ok(())
    }

    pub fn pause(&self) {
        self.shared.is_paused.store(true, Ordering::Relaxed);
        // No samples arrive while paused, so the regular flush would not run.
        self.shared.sink.flush();
    }

    pub fn resume(&self) {
        self.shared.is_paused.store(false, Ordering::Relaxed);
    }

    /// Why the capture stopped by itself, if it did.
    pub fn failure(&self) -> Option<CaptureFailure> {
        self.shared.sink.failure.get()
    }

    pub fn get_level_db(&self) -> f32 {
        f32::from_bits(self.shared.level_db.load(Ordering::Relaxed))
    }

    pub fn duration_ms(&self) -> u64 {
        let count = self.shared.sink.samples();
        if self.sample_rate == 0 || self.channels == 0 {
            return 0;
        }
        (count * 1000) / (self.sample_rate as u64 * self.channels as u64)
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    pub fn channels(&self) -> u16 {
        self.channels
    }

    pub fn stop(mut self) -> Result<PathBuf, AppError> {
        self.shared.is_recording.store(false, Ordering::Relaxed);
        release_stream(&mut self.stream);
        self.shared.sink.finish()?;
        Ok(self.output_path.clone())
    }
}

impl Drop for MicRecorder {
    /// Covers a recorder that is given up without `stop`, e.g. because the
    /// system audio half of a combined capture failed to start.
    fn drop(&mut self) {
        self.shared.is_recording.store(false, Ordering::Relaxed);
        release_stream(&mut self.stream);
        if let Err(error) = self.shared.sink.finish() {
            tracing::warn!(%error, "failed to finalize a discarded recording");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::io::{Cursor, SeekFrom};
    use std::rc::Rc;

    const RATE: u32 = 1000;

    fn spec(channels: u16) -> WavSpec {
        WavSpec {
            channels,
            sample_rate: RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        }
    }

    /// A disk that is full after `capacity` bytes.
    struct SmallDisk {
        inner: Cursor<Vec<u8>>,
        capacity: u64,
    }

    impl Write for SmallDisk {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.inner.position() + buf.len() as u64 > self.capacity {
                return Err(std::io::Error::other("disk full"));
            }
            self.inner.write(buf)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Seek for SmallDisk {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    #[test]
    fn write_error_sets_the_failure_state_and_stops_counting() {
        let disk = SmallDisk {
            inner: Cursor::new(Vec::new()),
            capacity: 44 + 20,
        };
        let sink = WavSink::new(WavWriter::new(disk, spec(1)).unwrap(), 1_000_000);

        sink.write(vec![1i16; 30].into_iter());
        sink.write(vec![1i16; 30].into_iter());

        assert!(matches!(sink.failure.get(), Some(CaptureFailure::Write(_))));
        assert_eq!(sink.samples(), 10);
    }

    #[test]
    fn duration_cap_is_reported_as_limit_reached() {
        let writer = WavWriter::new(Cursor::new(Vec::new()), spec(2)).unwrap();
        let sink = WavSink::new(writer, 10);

        sink.write(vec![1i16; 8].into_iter());
        assert_eq!(sink.failure.get(), None);
        sink.write(vec![1i16; 8].into_iter());

        assert_eq!(sink.failure.get(), Some(CaptureFailure::LimitReached));
        assert_eq!(sink.samples(), 10);
    }

    #[test]
    fn first_failure_wins() {
        let state = FailureState::default();
        state.report(CaptureFailure::Stream("unplugged".into()));
        state.report(CaptureFailure::LimitReached);
        assert_eq!(
            state.get(),
            Some(CaptureFailure::Stream("unplugged".into()))
        );
    }

    #[test]
    fn killed_process_leaves_a_readable_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("killed.wav");
        let sink = WavSink::new(WavWriter::create(&path, spec(2)).unwrap(), 1_000_000);

        // Twelve seconds in 100 ms buffers, then the process dies.
        for _ in 0..120 {
            sink.write(vec![7i16; 200].into_iter());
        }
        std::mem::forget(sink);

        let reader = hound::WavReader::open(&path).unwrap();
        assert!(
            reader.duration() >= 10 * RATE,
            "only {} frames are readable",
            reader.duration()
        );
    }

    #[test]
    fn recording_continues_correctly_after_a_flush() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("flushed.wav");
        let sink = WavSink::new(WavWriter::create(&path, spec(2)).unwrap(), 1_000_000);

        sink.write([1i16, 2, 3].into_iter());
        sink.flush(); // half a frame: must not disturb the write position
        sink.write([4i16].into_iter());
        sink.flush();
        sink.write([5i16, 6].into_iter());
        sink.finish().unwrap();
        sink.finish().unwrap();

        let samples: Vec<i16> = hound::WavReader::open(&path)
            .unwrap()
            .samples::<i16>()
            .map(Result::unwrap)
            .collect();
        assert_eq!(samples, [1, 2, 3, 4, 5, 6]);
    }

    #[test]
    fn sample_limit_respects_duration_and_wav_size() {
        assert_eq!(max_samples(16_000, 1), 4 * 60 * 60 * 16_000);
        let limit = max_samples(192_000, 6);
        assert!(limit * 2 < u64::from(u32::MAX));
        assert_eq!(limit % 6, 0);
    }

    #[test]
    fn level_is_clamped_to_the_silence_floor() {
        assert_eq!(level_db(std::iter::empty()), SILENCE_DB);
        assert_eq!(level_db([0.0, 0.0].into_iter()), SILENCE_DB);
        assert!(level_db([1.0, -1.0].into_iter()).abs() < 0.001);
    }

    struct FakeStream(Rc<Cell<u32>>);

    impl StreamTrait for FakeStream {
        fn play(&self) -> Result<(), cpal::PlayStreamError> {
            Ok(())
        }

        fn pause(&self) -> Result<(), cpal::PauseStreamError> {
            self.0.set(self.0.get() + 1);
            Ok(())
        }
    }

    #[test]
    fn stream_is_paused_before_it_is_dropped() {
        let pauses = Rc::new(Cell::new(0));
        let mut stream = Some(FakeStream(Rc::clone(&pauses)));

        release_stream(&mut stream);
        release_stream(&mut stream);

        assert!(stream.is_none());
        assert_eq!(pauses.get(), 1);
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn device_ids_survive_hot_plugging() {
        let before = names(&["Built-in", "USB Mic"]);
        let id = device_ids(&before)[1].clone();

        let after = names(&["Headset", "Built-in", "USB Mic"]);
        assert_eq!(find_device(&after, &id).unwrap(), 2);
    }

    #[test]
    fn devices_with_the_same_name_get_distinct_ids() {
        let list = names(&["Mic #2", "Mic", "Mic", "Mic"]);
        let ids = device_ids(&list);
        assert_eq!(ids, ["Mic #2", "Mic", "Mic #3", "Mic #4"]);
        for (index, id) in ids.iter().enumerate() {
            assert_eq!(find_device(&list, id).unwrap(), index);
        }
    }

    #[test]
    fn missing_device_is_reported_instead_of_using_another() {
        let error = find_device(&names(&["Built-in"]), "USB Mic").unwrap_err();
        assert!(matches!(
            error,
            AppError::AudioError {
                code: AudioErrorCode::DeviceNotFound,
                ..
            }
        ));
    }
}
