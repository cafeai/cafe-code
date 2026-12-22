use std::collections::HashMap;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use rtc::ice::mdns::MulticastDnsMode;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, Mutex, Notify};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceCandidateInit, RTCIceGatheringState, RTCIceServer, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState, RTCSessionDescription, SettingEngineBuilder,
};

const PROBE_REPLY: &[u8] = b"cafe-webrtc-helper-v1\n";

const OP_CREATE_PEER: u8 = 1;
const OP_ANSWER_SDP: u8 = 2;
const OP_ADD_ICE: u8 = 3;
const OP_LOCAL_ICE: u8 = 4;
const OP_LOCAL_ICE_DONE: u8 = 5;
const OP_PEER_OPEN: u8 = 6;
const OP_DC_DATA: u8 = 7;
const OP_DC_DRAIN: u8 = 8;
const OP_CLOSE_PEER: u8 = 9;

const FRAME_HEADER_BYTES: usize = 9;
const MAX_FRAME_PAYLOAD: usize = 24_576;
const MAX_FRAME_BYTES: usize = FRAME_HEADER_BYTES + MAX_FRAME_PAYLOAD;
const MAX_PEERS: usize = 16;
const MAX_HANDSHAKING_PEERS: usize = 8;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_SDP_BYTES: usize = 16_384;
const MAX_CANDIDATES_PER_PEER: usize = 32;
const MAX_CANDIDATE_BYTES: usize = 1_024;
const MAX_STUN_URLS: usize = 6;
const MAX_DC_PAYLOAD_BYTES: usize = 16_384;
const PER_PEER_BUFFER_LIMIT: usize = 1_048_576;
const LOW_WATER_THRESHOLD: usize = 256_000;
const GLOBAL_OUTBOUND_LIMIT: usize = 16 * 1024 * 1024;
const CHANNEL_LABEL: &str = "cafe-noise-v1";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreatePeerPayload {
    stun_urls: Vec<String>,
    offer_sdp: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AnswerSdpPayload {
    answer_sdp: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IceCandidatePayload {
    candidate: String,
    sdp_mid: Option<String>,
    // `camelCase` would derive `sdpMlineIndex`. The W3C name both peers use has
    // a capital L, and `deny_unknown_fields` turns the mismatch into a closed
    // peer in one direction and a rejected candidate in the other.
    #[serde(rename = "sdpMLineIndex")]
    sdp_mline_index: Option<u16>,
}

fn encode_frame(opcode: u8, peer_id: u32, payload: &[u8]) -> Result<Vec<u8>, &'static str> {
    if payload.len() > MAX_FRAME_PAYLOAD {
        return Err("frame payload exceeds limit");
    }
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.push(opcode);
    frame.extend_from_slice(&peer_id.to_be_bytes());
    frame.extend_from_slice(payload);
    Ok(frame)
}

fn decode_frame_header(
    header: &[u8; FRAME_HEADER_BYTES],
) -> Result<(usize, u8, u32), &'static str> {
    let payload_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    if payload_len > MAX_FRAME_PAYLOAD {
        return Err("incoming frame exceeds limit");
    }
    let opcode = header[4];
    let peer_id = u32::from_be_bytes([header[5], header[6], header[7], header[8]]);
    Ok((payload_len, opcode, peer_id))
}

struct FrameReader {
    buf: Vec<u8>,
    read_pos: usize,
    filled: usize,
}

impl FrameReader {
    fn new() -> Self {
        Self {
            buf: vec![0u8; MAX_FRAME_BYTES],
            read_pos: 0,
            filled: 0,
        }
    }

    fn buffered_len(&self) -> usize {
        self.filled - self.read_pos
    }

    fn reset(&mut self) {
        self.read_pos = 0;
        self.filled = 0;
    }

    fn compact(&mut self) {
        if self.read_pos == self.filled {
            self.reset();
        } else if self.read_pos > 0 {
            self.buf.copy_within(self.read_pos..self.filled, 0);
            self.filled -= self.read_pos;
            self.read_pos = 0;
        }
    }

    fn try_decode_frame(&mut self) -> io::Result<Option<(u8, u32, Vec<u8>)>> {
        let available = self.buffered_len();
        if available < FRAME_HEADER_BYTES {
            return Ok(None);
        }
        let mut header = [0u8; FRAME_HEADER_BYTES];
        header.copy_from_slice(&self.buf[self.read_pos..self.read_pos + FRAME_HEADER_BYTES]);
        let (len, opcode, peer_id) = match decode_frame_header(&header) {
            Ok(decoded) => decoded,
            Err(msg) => {
                self.reset();
                return Err(io::Error::new(io::ErrorKind::InvalidData, msg));
            }
        };
        let total_len = FRAME_HEADER_BYTES + len;
        if available < total_len {
            return Ok(None);
        }
        let payload_start = self.read_pos + FRAME_HEADER_BYTES;
        let payload_end = self.read_pos + total_len;
        let payload = self.buf[payload_start..payload_end].to_vec();
        self.read_pos = payload_end;
        if self.read_pos == self.filled {
            self.reset();
        }
        Ok(Some((opcode, peer_id, payload)))
    }

    async fn read_frame<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> io::Result<Option<(u8, u32, Vec<u8>)>> {
        loop {
            if let Some(frame) = self.try_decode_frame()? {
                return Ok(Some(frame));
            }
            self.compact();
            debug_assert!(self.filled < self.buf.len());
            let read_res = reader.read(&mut self.buf[self.filled..]).await;
            let n = match read_res {
                Ok(n) => n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    self.reset();
                    return Err(err);
                }
            };
            if n == 0 {
                if self.buffered_len() == 0 {
                    return Ok(None);
                }
                self.reset();
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated incoming frame",
                ));
            }
            self.filled += n;
        }
    }
}

fn extract_first_sdp_mid(sdp: &str) -> Option<String> {
    for line in sdp.lines() {
        let trimmed = line.trim();
        if let Some(mid) = trimmed.strip_prefix("a=mid:") {
            if !mid.is_empty() && mid.len() <= 64 {
                return Some(mid.to_string());
            }
        }
    }
    None
}

fn validate_create_payload(payload: &[u8]) -> Result<CreatePeerPayload, &'static str> {
    let parsed: CreatePeerPayload = serde_json::from_slice(payload).map_err(|_| "bad json")?;
    if parsed.stun_urls.len() > MAX_STUN_URLS {
        return Err("too many stun urls");
    }
    for url in &parsed.stun_urls {
        if url.is_empty() || url.len() > 256 || !url.starts_with("stun:") {
            return Err("invalid stun url");
        }
    }
    if parsed.offer_sdp.is_empty() || parsed.offer_sdp.len() > MAX_SDP_BYTES {
        return Err("invalid offer sdp");
    }
    Ok(parsed)
}

fn validate_ice_payload(payload: &[u8]) -> Result<IceCandidatePayload, &'static str> {
    let parsed: IceCandidatePayload =
        serde_json::from_slice(payload).map_err(|_| "bad ice json")?;
    if parsed.candidate.len() > MAX_CANDIDATE_BYTES {
        return Err("candidate too large");
    }
    if let Some(mid) = &parsed.sdp_mid {
        if mid.len() > 64 {
            return Err("sdpMid too large");
        }
    }
    if let Some(index) = parsed.sdp_mline_index {
        if index > 16 {
            return Err("sdpMLineIndex out of range");
        }
    }
    Ok(parsed)
}

struct QueuedBytesGuard {
    len: usize,
    peer_queued: Arc<AtomicUsize>,
    global_queued: Arc<AtomicUsize>,
}

impl Drop for QueuedBytesGuard {
    fn drop(&mut self) {
        self.peer_queued.fetch_sub(self.len, Ordering::SeqCst);
        self.global_queued.fetch_sub(self.len, Ordering::SeqCst);
    }
}

struct QueuedData {
    bytes: Bytes,
    _guard: QueuedBytesGuard,
}

struct HandshakeLease {
    held: AtomicBool,
    counter: Arc<AtomicUsize>,
}

impl HandshakeLease {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        Self {
            held: AtomicBool::new(true),
            counter,
        }
    }

    fn release(&self) {
        if self.held.swap(false, Ordering::SeqCst) {
            self.counter.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

impl Drop for HandshakeLease {
    fn drop(&mut self) {
        self.release();
    }
}

struct PeerHandle {
    peer_id: u32,
    closed: AtomicBool,
    close_notified: AtomicBool,
    opened: AtomicBool,
    has_channel: AtomicBool,
    remote_candidates: AtomicUsize,
    peer_queued: Arc<AtomicUsize>,
    global_queued: Arc<AtomicUsize>,
    handshake_lease: HandshakeLease,
    sig_tx: Mutex<Option<mpsc::Sender<IceCandidatePayload>>>,
    data_tx: Mutex<Option<mpsc::Sender<QueuedData>>>,
    pc: Mutex<Option<Arc<dyn PeerConnection>>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    closed_tx: mpsc::UnboundedSender<(u32, bool)>,
    notify_close: Notify,
}

impl PeerHandle {
    fn new(
        peer_id: u32,
        global_queued: Arc<AtomicUsize>,
        handshaking_counter: Arc<AtomicUsize>,
        sig_tx: mpsc::Sender<IceCandidatePayload>,
        out_tx: mpsc::Sender<Vec<u8>>,
        closed_tx: mpsc::UnboundedSender<(u32, bool)>,
    ) -> Arc<Self> {
        Arc::new(Self {
            peer_id,
            closed: AtomicBool::new(false),
            close_notified: AtomicBool::new(false),
            opened: AtomicBool::new(false),
            has_channel: AtomicBool::new(false),
            remote_candidates: AtomicUsize::new(0),
            peer_queued: Arc::new(AtomicUsize::new(0)),
            global_queued,
            handshake_lease: HandshakeLease::new(handshaking_counter),
            sig_tx: Mutex::new(Some(sig_tx)),
            data_tx: Mutex::new(None),
            pc: Mutex::new(None),
            out_tx,
            closed_tx,
            notify_close: Notify::new(),
        })
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn request_close(&self, notify_node: bool) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.handshake_lease.release();
            self.notify_close.notify_waiters();
            let _ = self.closed_tx.send((self.peer_id, notify_node));
        }
    }

    async fn emit(&self, opcode: u8, payload: &[u8]) {
        if let Ok(frame) = encode_frame(opcode, self.peer_id, payload) {
            let _ = self.out_tx.send(frame).await;
        }
    }

    async fn shutdown(&self, notify_node: bool) {
        self.closed.store(true, Ordering::SeqCst);
        self.handshake_lease.release();
        self.notify_close.notify_waiters();
        {
            let mut sig = self.sig_tx.lock().await;
            *sig = None;
        }
        {
            let mut data = self.data_tx.lock().await;
            *data = None;
        }
        let pc = self.pc.lock().await.take();
        if let Some(pc) = pc {
            let _ = pc.close().await;
        }
        if notify_node && !self.close_notified.swap(true, Ordering::SeqCst) {
            self.emit(OP_CLOSE_PEER, &[]).await;
        }
    }

    fn reserve_queued_bytes(&self, len: usize) -> Option<QueuedBytesGuard> {
        if len == 0 || len > MAX_DC_PAYLOAD_BYTES || self.is_closed() {
            return None;
        }
        loop {
            let prev_global = self.global_queued.load(Ordering::Acquire);
            if prev_global.saturating_add(len) > GLOBAL_OUTBOUND_LIMIT {
                return None;
            }
            if self
                .global_queued
                .compare_exchange_weak(
                    prev_global,
                    prev_global + len,
                    Ordering::SeqCst,
                    Ordering::Acquire,
                )
                .is_ok()
            {
                break;
            }
        }
        loop {
            let prev_peer = self.peer_queued.load(Ordering::Acquire);
            if prev_peer.saturating_add(len) > PER_PEER_BUFFER_LIMIT {
                self.global_queued.fetch_sub(len, Ordering::SeqCst);
                return None;
            }
            if self
                .peer_queued
                .compare_exchange_weak(
                    prev_peer,
                    prev_peer + len,
                    Ordering::SeqCst,
                    Ordering::Acquire,
                )
                .is_ok()
            {
                break;
            }
        }
        Some(QueuedBytesGuard {
            len,
            peer_queued: Arc::clone(&self.peer_queued),
            global_queued: Arc::clone(&self.global_queued),
        })
    }
}

struct PeerEventHandler {
    peer: Arc<PeerHandle>,
    offer_mid: Option<String>,
    gathering_done: AtomicBool,
}

#[async_trait]
impl PeerConnectionEventHandler for PeerEventHandler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if self.peer.is_closed() {
            return;
        }
        if let Ok(init) = event.candidate.to_json() {
            let normalized_mid = match init.sdp_mid {
                Some(ref mid) if !mid.is_empty() => Some(mid.clone()),
                _ => self.offer_mid.clone(),
            };
            let payload = IceCandidatePayload {
                candidate: init.candidate,
                sdp_mid: normalized_mid,
                sdp_mline_index: init.sdp_mline_index.or(Some(0)),
            };
            if let Ok(bytes) = serde_json::to_vec(&payload) {
                self.peer.emit(OP_LOCAL_ICE, &bytes).await;
            }
        }
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete
            && !self.gathering_done.swap(true, Ordering::SeqCst)
            && !self.peer.is_closed()
        {
            self.peer.emit(OP_LOCAL_ICE_DONE, &[]).await;
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(
            state,
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
        ) {
            self.peer.request_close(true);
        }
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        if self.peer.is_closed() || self.peer.has_channel.swap(true, Ordering::SeqCst) {
            self.peer.request_close(true);
            return;
        }
        let Ok(label) = dc.label().await else {
            self.peer.request_close(true);
            return;
        };
        let Ok(ordered) = dc.ordered().await else {
            self.peer.request_close(true);
            return;
        };
        let Ok(max_life) = dc.max_packet_life_time().await else {
            self.peer.request_close(true);
            return;
        };
        let Ok(max_retx) = dc.max_retransmits().await else {
            self.peer.request_close(true);
            return;
        };
        if label != CHANNEL_LABEL || !ordered || max_life.is_some() || max_retx.is_some() {
            self.peer.request_close(true);
            return;
        }
        let _ = dc
            .set_buffered_amount_low_threshold(LOW_WATER_THRESHOLD as u32)
            .await;

        let peer = Arc::clone(&self.peer);
        tokio::spawn(async move {
            run_data_channel_pump(peer, dc).await;
        });
    }
}

async fn try_activate_open(
    peer: &Arc<PeerHandle>,
    dc: &Arc<dyn DataChannel>,
    low_notify: &Arc<Notify>,
    writer_handle: &mut Option<tokio::task::JoinHandle<()>>,
) -> bool {
    let tx = {
        let mut data_tx = peer.data_tx.lock().await;
        if peer.is_closed() {
            return false;
        }
        let peer_ref = Arc::clone(peer);
        let dc_ref = Arc::clone(dc);
        let notify_ref = Arc::clone(low_notify);
        let (tx, rx) = mpsc::channel::<QueuedData>(256);
        *writer_handle = Some(tokio::spawn(async move {
            run_data_channel_writer(peer_ref, dc_ref, rx, notify_ref).await;
        }));
        *data_tx = Some(tx.clone());
        tx
    };
    let _ = tx;
    peer.emit(OP_PEER_OPEN, &[]).await;
    true
}

async fn run_data_channel_pump(peer: Arc<PeerHandle>, dc: Arc<dyn DataChannel>) {
    let low_notify = Arc::new(Notify::new());
    let mut writer_handle = None;

    if matches!(dc.ready_state().await, Ok(RTCDataChannelState::Open))
        && !peer.opened.swap(true, Ordering::SeqCst)
    {
        peer.handshake_lease.release();
        if !try_activate_open(&peer, &dc, &low_notify, &mut writer_handle).await {
            return;
        }
    }

    loop {
        let evt = tokio::select! {
            _ = peer.notify_close.notified() => break,
            evt = dc.poll() => evt,
        };
        let Some(evt) = evt else {
            break;
        };
        match evt {
            DataChannelEvent::OnOpen => {
                if !peer.opened.swap(true, Ordering::SeqCst) {
                    peer.handshake_lease.release();
                    if !try_activate_open(&peer, &dc, &low_notify, &mut writer_handle).await {
                        break;
                    }
                }
            }
            DataChannelEvent::OnMessage(msg) => {
                if msg.is_string || msg.data.is_empty() || msg.data.len() > MAX_DC_PAYLOAD_BYTES {
                    peer.request_close(true);
                    break;
                }
                peer.emit(OP_DC_DATA, &msg.data).await;
            }
            DataChannelEvent::OnBufferedAmountLow => {
                low_notify.notify_one();
            }
            DataChannelEvent::OnClose | DataChannelEvent::OnError => {
                break;
            }
            _ => {}
        }
    }

    *peer.data_tx.lock().await = None;
    let _ = dc.close().await;
    if let Some(handle) = writer_handle {
        let _ = handle.await;
    }
    peer.request_close(true);
}

async fn run_data_channel_writer(
    peer: Arc<PeerHandle>,
    dc: Arc<dyn DataChannel>,
    mut rx: mpsc::Receiver<QueuedData>,
    low_notify: Arc<Notify>,
) {
    let mut sent_since_drain: usize = 0;
    loop {
        if peer.is_closed() {
            break;
        }
        let item = match rx.try_recv() {
            Ok(item) => item,
            Err(mpsc::error::TryRecvError::Disconnected) => break,
            Err(mpsc::error::TryRecvError::Empty) => {
                if sent_since_drain >= LOW_WATER_THRESHOLD {
                    loop {
                        if peer.is_closed() {
                            return;
                        }
                        match dc.outstanding_bytes().await {
                            Ok(n) if n <= LOW_WATER_THRESHOLD => {
                                sent_since_drain = 0;
                                peer.emit(OP_DC_DRAIN, &[]).await;
                                break;
                            }
                            Ok(_) => {}
                            Err(_) => {
                                peer.request_close(true);
                                return;
                            }
                        }
                        tokio::select! {
                            _ = peer.notify_close.notified() => return,
                            _ = low_notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
                            next = rx.recv() => {
                                match next {
                                    Some(item) => {
                                        if send_dc_item(&peer, &dc, item, &mut sent_since_drain).await.is_err() {
                                            return;
                                        }
                                        continue;
                                    }
                                    None => return,
                                }
                            }
                        }
                    }
                }
                match tokio::select! {
                    _ = peer.notify_close.notified() => None,
                    next = rx.recv() => next,
                } {
                    Some(item) => item,
                    None => break,
                }
            }
        };
        if send_dc_item(&peer, &dc, item, &mut sent_since_drain)
            .await
            .is_err()
        {
            break;
        }
    }
}

async fn send_dc_item(
    peer: &Arc<PeerHandle>,
    dc: &Arc<dyn DataChannel>,
    item: QueuedData,
    sent_since_drain: &mut usize,
) -> Result<(), ()> {
    let len = item.bytes.len();
    let payload = BytesMut::from(item.bytes.as_ref());
    drop(item);
    let send_res = tokio::select! {
        _ = peer.notify_close.notified() => return Err(()),
        res = dc.send(payload) => res,
    };
    if send_res.is_err() {
        peer.request_close(true);
        return Err(());
    }
    *sent_since_drain = sent_since_drain.saturating_add(len);
    Ok(())
}

async fn build_answer_peer_connection(
    stun_urls: Vec<String>,
    handler: Arc<dyn PeerConnectionEventHandler>,
) -> webrtc::error::Result<Arc<dyn PeerConnection>> {
    let ice_servers = if stun_urls.is_empty() {
        Vec::new()
    } else {
        vec![RTCIceServer {
            urls: stun_urls,
            ..Default::default()
        }]
    };
    let build_with = |mdns: MulticastDnsMode| {
        let config = RTCConfigurationBuilder::default()
            .with_ice_servers(ice_servers.clone())
            .build();
        let settings = SettingEngineBuilder::new()
            .with_multicast_dns_mode(mdns)
            .with_ice_timeouts(
                Some(Duration::from_secs(5)),
                Some(Duration::from_secs(15)),
                Some(Duration::from_secs(2)),
            )
            .with_dcep_handshake_timeout(Some(HANDSHAKE_TIMEOUT))
            .build();
        PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_setting_engine(settings)
            .with_handler(Arc::clone(&handler))
            .with_udp_addrs(vec!["0.0.0.0:0".to_string(), "[::]:0".to_string()])
            .with_data_channel_send_buffer_limit(PER_PEER_BUFFER_LIMIT)
            .build()
    };

    match build_with(MulticastDnsMode::QueryOnly).await {
        Ok(pc) => Ok(Arc::new(pc)),
        Err(_) => Ok(Arc::new(build_with(MulticastDnsMode::Disabled).await?)),
    }
}

async fn run_peer_signaling(
    peer: Arc<PeerHandle>,
    req: CreatePeerPayload,
    mut sig_rx: mpsc::Receiver<IceCandidatePayload>,
) {
    let handshake_peer = Arc::clone(&peer);
    tokio::spawn(async move {
        tokio::select! {
            _ = handshake_peer.notify_close.notified() => {}
            _ = tokio::time::sleep(HANDSHAKE_TIMEOUT) => {
                if !handshake_peer.opened.load(Ordering::Acquire) {
                    handshake_peer.request_close(true);
                }
            }
        }
    });

    let offer_mid = extract_first_sdp_mid(&req.offer_sdp);
    let handler: Arc<dyn PeerConnectionEventHandler> = Arc::new(PeerEventHandler {
        peer: Arc::clone(&peer),
        offer_mid,
        gathering_done: AtomicBool::new(false),
    });

    let pc = match build_answer_peer_connection(req.stun_urls, handler).await {
        Ok(pc) => pc,
        Err(_) => {
            peer.request_close(true);
            return;
        }
    };
    {
        let mut pc_slot = peer.pc.lock().await;
        if peer.is_closed() {
            drop(pc_slot);
            let _ = pc.close().await;
            return;
        }
        *pc_slot = Some(Arc::clone(&pc));
    }

    let Ok(offer) = RTCSessionDescription::offer(req.offer_sdp) else {
        peer.request_close(true);
        return;
    };
    if pc.set_remote_description(offer).await.is_err() {
        peer.request_close(true);
        return;
    }
    let Ok(answer) = pc.create_answer(None).await else {
        peer.request_close(true);
        return;
    };
    if answer.sdp.is_empty() || answer.sdp.len() > MAX_SDP_BYTES {
        peer.request_close(true);
        return;
    }
    if pc.set_local_description(answer.clone()).await.is_err() {
        peer.request_close(true);
        return;
    }
    let Ok(answer_bytes) = serde_json::to_vec(&AnswerSdpPayload {
        answer_sdp: answer.sdp,
    }) else {
        peer.request_close(true);
        return;
    };
    if peer.is_closed() {
        return;
    }
    peer.emit(OP_ANSWER_SDP, &answer_bytes).await;

    loop {
        let candidate = tokio::select! {
            _ = peer.notify_close.notified() => break,
            cand = sig_rx.recv() => cand,
        };
        let Some(candidate) = candidate else {
            break;
        };
        if candidate.candidate.is_empty() {
            continue;
        }
        let init = RTCIceCandidateInit {
            candidate: candidate.candidate,
            sdp_mid: candidate.sdp_mid,
            sdp_mline_index: candidate.sdp_mline_index,
            username_fragment: None,
            url: None,
        };
        if pc.add_ice_candidate(init).await.is_err() {
            peer.request_close(true);
            break;
        }
    }
}

enum IpcEvent {
    PeerClosed(u32, bool),
    Shutdown,
    Frame(io::Result<Option<(u8, u32, Vec<u8>)>>),
}

async fn next_ipc_event<R, S>(
    reader: &mut R,
    frame_reader: &mut FrameReader,
    closed_rx: &mut mpsc::UnboundedReceiver<(u32, bool)>,
    shutdown: S,
) -> IpcEvent
where
    R: AsyncRead + Unpin,
    S: std::future::Future<Output = ()>,
{
    tokio::select! {
        biased;
        Some((peer_id, notify_node)) = closed_rx.recv() => {
            IpcEvent::PeerClosed(peer_id, notify_node)
        }
        _ = shutdown => IpcEvent::Shutdown,
        frame_res = frame_reader.read_frame(reader) => IpcEvent::Frame(frame_res),
    }
}

async fn run_ipc() -> i32 {
    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(1024);
    let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<(u32, bool)>();

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if stdout.write_all(&frame).await.is_err() {
                break;
            }
            if out_rx.is_empty() && stdout.flush().await.is_err() {
                break;
            }
        }
    });

    let global_queued = Arc::new(AtomicUsize::new(0));
    let handshaking = Arc::new(AtomicUsize::new(0));
    let mut peers: HashMap<u32, Arc<PeerHandle>> = HashMap::new();
    let mut exit_code = 0;
    let mut frame_reader = FrameReader::new();

    loop {
        match next_ipc_event(
            &mut stdin,
            &mut frame_reader,
            &mut closed_rx,
            shutdown_signal(),
        )
        .await
        {
            IpcEvent::PeerClosed(peer_id, notify_node) => {
                if let Some(peer) = peers.remove(&peer_id) {
                    peer.shutdown(notify_node).await;
                }
            }
            IpcEvent::Shutdown => {
                break;
            }
            IpcEvent::Frame(frame_res) => match frame_res {
                Ok(None) => break,
                Err(_) => {
                    exit_code = 1;
                    break;
                }
                Ok(Some((opcode, peer_id, payload))) => {
                    if peer_id == 0 {
                        exit_code = 1;
                        break;
                    }
                    match opcode {
                        OP_CREATE_PEER => {
                            if peers.contains_key(&peer_id)
                                || peers.len() >= MAX_PEERS
                                || handshaking.load(Ordering::Acquire) >= MAX_HANDSHAKING_PEERS
                            {
                                if let Ok(frame) = encode_frame(OP_CLOSE_PEER, peer_id, &[]) {
                                    let _ = out_tx.send(frame).await;
                                }
                                continue;
                            }
                            let Ok(req) = validate_create_payload(&payload) else {
                                if let Ok(frame) = encode_frame(OP_CLOSE_PEER, peer_id, &[]) {
                                    let _ = out_tx.send(frame).await;
                                }
                                continue;
                            };
                            handshaking.fetch_add(1, Ordering::SeqCst);
                            let (sig_tx, sig_rx) = mpsc::channel(MAX_CANDIDATES_PER_PEER);
                            let peer = PeerHandle::new(
                                peer_id,
                                Arc::clone(&global_queued),
                                Arc::clone(&handshaking),
                                sig_tx,
                                out_tx.clone(),
                                closed_tx.clone(),
                            );
                            peers.insert(peer_id, Arc::clone(&peer));
                            tokio::spawn(async move {
                                run_peer_signaling(peer, req, sig_rx).await;
                            });
                        }
                        OP_ADD_ICE => {
                            let Some(peer) = peers.get(&peer_id).cloned() else {
                                continue;
                            };
                            let count = peer.remote_candidates.fetch_add(1, Ordering::SeqCst) + 1;
                            if count > MAX_CANDIDATES_PER_PEER {
                                peers.remove(&peer_id);
                                peer.shutdown(true).await;
                                continue;
                            }
                            let Ok(cand) = validate_ice_payload(&payload) else {
                                peers.remove(&peer_id);
                                peer.shutdown(true).await;
                                continue;
                            };
                            let tx = peer.sig_tx.lock().await.clone();
                            if let Some(tx) = tx {
                                if tx.try_send(cand).is_err() {
                                    peers.remove(&peer_id);
                                    peer.shutdown(true).await;
                                }
                            }
                        }
                        OP_DC_DATA => {
                            let Some(peer) = peers.get(&peer_id).cloned() else {
                                continue;
                            };
                            let Some(guard) = peer.reserve_queued_bytes(payload.len()) else {
                                peers.remove(&peer_id);
                                peer.shutdown(true).await;
                                continue;
                            };
                            let tx = peer.data_tx.lock().await.clone();
                            let Some(tx) = tx else {
                                drop(guard);
                                peers.remove(&peer_id);
                                peer.shutdown(true).await;
                                continue;
                            };
                            let queued = QueuedData {
                                bytes: Bytes::from(payload),
                                _guard: guard,
                            };
                            if tx.try_send(queued).is_err() {
                                peers.remove(&peer_id);
                                peer.shutdown(true).await;
                            }
                        }
                        OP_CLOSE_PEER => {
                            if let Some(peer) = peers.remove(&peer_id) {
                                peer.shutdown(false).await;
                            }
                        }
                        _ => {
                            exit_code = 1;
                            break;
                        }
                    }
                }
            },
        }
    }

    for (_, peer) in peers.drain() {
        peer.shutdown(false).await;
    }
    drop(out_tx);
    let _ = writer_task.await;
    exit_code
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let (Ok(mut sigterm), Ok(mut sigint)) = (
            signal(SignalKind::terminate()),
            signal(SignalKind::interrupt()),
        ) {
            tokio::select! {
                _ = sigterm.recv() => {}
                _ = sigint.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.as_slice() == ["--probe"] {
        let _ = io::stdout().write_all(PROBE_REPLY);
        let _ = io::stdout().flush();
        return;
    }
    if !args.is_empty() {
        let _ = io::stderr().write_all(b"Usage: cafe-webrtc-helper [--probe]\n");
        std::process::exit(2);
    }

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(_) => std::process::exit(1),
    };
    let code = rt.block_on(run_ipc());
    if code != 0 {
        std::process::exit(code);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::data_channel::RTCDataChannelInit;

    #[test]
    fn frame_roundtrip_and_bounds() {
        let payload = b"hello-webrtc";
        let frame = encode_frame(OP_DC_DATA, 42, payload).expect("encode frame");
        let mut header = [0u8; FRAME_HEADER_BYTES];
        header.copy_from_slice(&frame[..FRAME_HEADER_BYTES]);
        let (len, op, peer) = decode_frame_header(&header).expect("decode header");
        assert_eq!(len, payload.len());
        assert_eq!(op, OP_DC_DATA);
        assert_eq!(peer, 42);
        assert_eq!(&frame[FRAME_HEADER_BYTES..], payload);

        let oversized = vec![0u8; MAX_FRAME_PAYLOAD + 1];
        assert!(encode_frame(OP_DC_DATA, 1, &oversized).is_err());

        let mut bad_header = [0u8; FRAME_HEADER_BYTES];
        bad_header[..4].copy_from_slice(&((MAX_FRAME_PAYLOAD + 1) as u32).to_be_bytes());
        assert!(decode_frame_header(&bad_header).is_err());
    }

    #[test]
    fn ice_candidates_use_the_w3c_field_names_in_both_directions() {
        // The exact JSON shape Node and the browser send and accept.
        let wire = br#"{"candidate":"candidate:1 1 udp 1 192.0.2.1 9 typ host","sdpMid":"0","sdpMLineIndex":3}"#;
        let parsed = validate_ice_payload(wire).expect("standard candidate");
        assert_eq!(parsed.sdp_mline_index, Some(3));
        let encoded = serde_json::to_value(&parsed).expect("encode candidate");
        let expected: serde_json::Value = serde_json::from_slice(wire).expect("fixture json");
        assert_eq!(encoded, expected);

        let misspelled = br#"{"candidate":"","sdpMid":null,"sdpMlineIndex":0}"#;
        assert!(validate_ice_payload(misspelled).is_err());
    }

    #[test]
    fn payload_validation_rejects_oversized_and_unknown_fields() {
        let valid = serde_json::to_vec(&serde_json::json!({
            "stunUrls": ["stun:relay-uk.cafecode.sh:3478"],
            "offerSdp": "v=0\r\na=mid:0\r\n"
        }))
        .unwrap();
        let parsed = validate_create_payload(&valid).expect("valid create");
        assert_eq!(
            extract_first_sdp_mid(&parsed.offer_sdp),
            Some("0".to_string())
        );

        let unknown_field = serde_json::to_vec(&serde_json::json!({
            "stunUrls": [],
            "offerSdp": "v=0\r\n",
            "extra": 1
        }))
        .unwrap();
        assert!(validate_create_payload(&unknown_field).is_err());

        let bad_stun = serde_json::to_vec(&serde_json::json!({
            "stunUrls": ["turn:evil.example:3478"],
            "offerSdp": "v=0\r\n"
        }))
        .unwrap();
        assert!(validate_create_payload(&bad_stun).is_err());

        let oversized_sdp = serde_json::to_vec(&serde_json::json!({
            "stunUrls": [],
            "offerSdp": "a".repeat(MAX_SDP_BYTES + 1)
        }))
        .unwrap();
        assert!(validate_create_payload(&oversized_sdp).is_err());
    }

    struct LoopbackHandler {
        ice_tx: mpsc::UnboundedSender<RTCIceCandidateInit>,
        dc_tx: mpsc::UnboundedSender<Arc<dyn DataChannel>>,
    }

    #[async_trait]
    impl PeerConnectionEventHandler for LoopbackHandler {
        async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
            if let Ok(init) = event.candidate.to_json() {
                let _ = self.ice_tx.send(init);
            }
        }

        async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
            let _ = self.dc_tx.send(dc);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn loopback_webrtc_datachannel_binary_roundtrip() {
        let (offer_ice_tx, mut offer_ice_rx) = mpsc::unbounded_channel();
        let (answer_ice_tx, mut answer_ice_rx) = mpsc::unbounded_channel();
        let (unused_dc_tx, _) = mpsc::unbounded_channel();
        let (answer_dc_tx, mut answer_dc_rx) = mpsc::unbounded_channel();

        let make_pc = |ice_tx, dc_tx| async move {
            let settings = SettingEngineBuilder::new()
                .with_multicast_dns_mode(MulticastDnsMode::Disabled)
                .with_include_loopback_candidate(true)
                .build();
            PeerConnectionBuilder::new()
                .with_configuration(RTCConfigurationBuilder::default().build())
                .with_setting_engine(settings)
                .with_handler(Arc::new(LoopbackHandler { ice_tx, dc_tx }))
                .with_udp_addrs(vec!["127.0.0.1:0".to_string()])
                .with_data_channel_send_buffer_limit(PER_PEER_BUFFER_LIMIT)
                .build()
                .await
                .expect("build loopback peer")
        };

        let offerer = make_pc(offer_ice_tx, unused_dc_tx).await;
        let answerer = make_pc(answer_ice_tx, answer_dc_tx).await;

        let init = RTCDataChannelInit {
            ordered: true,
            ..Default::default()
        };
        let offer_dc = offerer
            .create_data_channel(CHANNEL_LABEL, Some(init))
            .await
            .expect("create data channel");

        let offer = offerer.create_offer(None).await.expect("create offer");
        offerer
            .set_local_description(offer.clone())
            .await
            .expect("set offer local");
        answerer
            .set_remote_description(offer)
            .await
            .expect("set offer remote");
        let answer = answerer.create_answer(None).await.expect("create answer");
        answerer
            .set_local_description(answer.clone())
            .await
            .expect("set answer local");
        offerer
            .set_remote_description(answer)
            .await
            .expect("set answer remote");

        let trickle = tokio::time::timeout(Duration::from_secs(5), async {
            let mut answer_dc: Option<Arc<dyn DataChannel>> = None;
            let mut offer_open =
                matches!(offer_dc.ready_state().await, Ok(RTCDataChannelState::Open));
            let mut answer_open = false;

            while !offer_open || !answer_open {
                tokio::select! {
                    Some(cand) = offer_ice_rx.recv() => {
                        let _ = answerer.add_ice_candidate(cand).await;
                    }
                    Some(cand) = answer_ice_rx.recv() => {
                        let _ = offerer.add_ice_candidate(cand).await;
                    }
                    Some(dc) = answer_dc_rx.recv(), if answer_dc.is_none() => {
                        assert_eq!(dc.label().await.unwrap(), CHANNEL_LABEL);
                        assert!(dc.ordered().await.unwrap());
                        assert!(dc.max_packet_life_time().await.unwrap().is_none());
                        assert!(dc.max_retransmits().await.unwrap().is_none());
                        if matches!(dc.ready_state().await, Ok(RTCDataChannelState::Open)) {
                            answer_open = true;
                        }
                        answer_dc = Some(dc);
                    }
                    Some(evt) = offer_dc.poll(), if !offer_open => {
                        if matches!(evt, DataChannelEvent::OnOpen) {
                            offer_open = true;
                        }
                    }
                    Some(evt) = async {
                        match answer_dc.as_ref() {
                            Some(dc) if !answer_open => dc.poll().await,
                            _ => std::future::pending().await,
                        }
                    } => {
                        if matches!(evt, DataChannelEvent::OnOpen) {
                            answer_open = true;
                        }
                    }
                }
            }
            answer_dc.expect("answer data channel")
        })
        .await
        .expect("datachannels open within 5s");

        let payload = vec![0xabu8; 16_384];
        offer_dc
            .send(BytesMut::from(payload.as_slice()))
            .await
            .expect("send 16 KiB frame");

        let received = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(evt) = trickle.poll().await {
                if let DataChannelEvent::OnMessage(msg) = evt {
                    assert!(!msg.is_string);
                    return msg.data.to_vec();
                }
            }
            panic!("channel closed before receiving message");
        })
        .await
        .expect("receive 16 KiB frame");
        assert_eq!(received, payload);

        let reply = vec![0x55u8; 4096];
        trickle
            .send(BytesMut::from(reply.as_slice()))
            .await
            .expect("send reply");
        let echoed = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(evt) = offer_dc.poll().await {
                if let DataChannelEvent::OnMessage(msg) = evt {
                    assert!(!msg.is_string);
                    return msg.data.to_vec();
                }
            }
            panic!("offer channel closed before receiving reply");
        })
        .await
        .expect("receive reply");
        assert_eq!(echoed, reply);

        let _ = offerer.close().await;
        let _ = answerer.close().await;
    }
}

#[cfg(test)]
mod framing_tests;
