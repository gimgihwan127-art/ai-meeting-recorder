package com.aimeeting.recorder;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.os.SystemClock;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;

/** 16bit 모노 PCM → AAC(.m4a) 파일 */
final class AacWriter {
    private final MediaCodec codec;
    private final MediaMuxer muxer;
    private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
    private final int rate;
    private int track = -1;
    private boolean muxerStarted = false;
    private long samples = 0;

    AacWriter(File file, int rate) throws IOException {
        this.rate = rate;
        MediaFormat fmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, 1);
        fmt.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        fmt.setInteger(MediaFormat.KEY_BIT_RATE, 32000);
        fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
        codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        codec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        codec.start();
        muxer = new MediaMuxer(file.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
    }

    void write(byte[] data, int len) {
        int off = 0;
        while (off < len) {
            int idx = codec.dequeueInputBuffer(10000);
            if (idx < 0) { drain(false); continue; }
            ByteBuffer in = codec.getInputBuffer(idx);
            in.clear();
            int n = Math.min(in.remaining(), len - off);
            n -= n % 2;
            in.put(data, off, n);
            codec.queueInputBuffer(idx, 0, n, samples * 1000000L / rate, 0);
            samples += n / 2;
            off += n;
            drain(false);
        }
    }

    private void drain(boolean eos) {
        long deadline = SystemClock.elapsedRealtime() + 3000;
        while (true) {
            int idx = codec.dequeueOutputBuffer(info, eos ? 10000 : 0);
            if (idx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!eos || SystemClock.elapsedRealtime() > deadline) return;
            } else if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                track = muxer.addTrack(codec.getOutputFormat());
                muxer.start();
                muxerStarted = true;
            } else if (idx >= 0) {
                ByteBuffer out = codec.getOutputBuffer(idx);
                if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) info.size = 0;
                if (info.size > 0 && muxerStarted && out != null) {
                    out.position(info.offset);
                    out.limit(info.offset + info.size);
                    muxer.writeSampleData(track, out, info);
                }
                codec.releaseOutputBuffer(idx, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return;
            }
        }
    }

    void finish() {
        try {
            int idx = codec.dequeueInputBuffer(100000);
            if (idx >= 0) codec.queueInputBuffer(idx, 0, 0, samples * 1000000L / rate, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
            drain(true);
        } finally {
            try { codec.stop(); } catch (Exception ignored) {}
            codec.release();
            try { if (muxerStarted) muxer.stop(); } catch (Exception ignored) {}
            muxer.release();
        }
    }
}
