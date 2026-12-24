// Private, per-viewer VideoToolbox session. Called serially by the capture worker.
#import <Foundation/Foundation.h>
#import <CoreMedia/CoreMedia.h>
#import <VideoToolbox/VideoToolbox.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

typedef struct {
    VTCompressionSessionRef session;
    CMSampleBufferRef sample;
    uint32_t bps, fps;
    size_t width, height;
} Video;

void dl_video_destroy(Video *v) {
    if (!v) return;
    if (v->session) {
        VTCompressionSessionInvalidate(v->session);
        CFRelease(v->session);
    }
    if (v->sample) CFRelease(v->sample);
    free(v);
}

static void output(void *ctx, void *ref, OSStatus status, VTEncodeInfoFlags flags,
                   CMSampleBufferRef sample) {
    if (!status && sample && !(flags & kVTEncodeInfo_FrameDropped))
        ((Video *)ctx)->sample = (CMSampleBufferRef)CFRetain(sample);
}

#define KEY(s) (__bridge NSString *)(s)
static Video *create(size_t width, size_t height) {
    Video *v = calloc(1, sizeof(*v));
    if (!v) return NULL;
    v->width = width;
    v->height = height;
    NSDictionary *spec = @{
        KEY(kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder): @YES,
    };
    NSDictionary *attrs = @{
        KEY(kCVPixelBufferPixelFormatTypeKey): @(kCVPixelFormatType_32BGRA),
        KEY(kCVPixelBufferIOSurfacePropertiesKey): @{},
    };
    // Level constraints include macroblocks per second at the highest
    // selectable rate. Use one level per size to keep fps changes seamless.
    size_t blocks = ((width + 15) / 16) * ((height + 15) / 16);
    CFStringRef profile = blocks <= 8704 ? kVTProfileLevel_H264_Baseline_4_2
        : blocks <= 16384 ? kVTProfileLevel_H264_Baseline_5_1
        : kVTProfileLevel_H264_Baseline_5_2;
    NSDictionary *options = @{
        KEY(kVTCompressionPropertyKey_RealTime): @YES,
        KEY(kVTCompressionPropertyKey_ProfileLevel): KEY(profile),
        KEY(kVTCompressionPropertyKey_AllowFrameReordering): @NO,
        KEY(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration): @2,
    };
    if (VTCompressionSessionCreate(NULL, (int32_t)width, (int32_t)height,
          kCMVideoCodecType_H264, (__bridge CFDictionaryRef)spec, (__bridge CFDictionaryRef)attrs,
          NULL, output, v, &v->session) ||
        VTSessionSetProperties(v->session, (__bridge CFDictionaryRef)options)) {
        dl_video_destroy(v);
        return NULL;
    }
    return v;
}

// Convert length-prefixed AVCC to Annex B, including decoder state on every IDR.
static NSData *packet(Video *v) {
    CMFormatDescriptionRef desc = CMSampleBufferGetFormatDescription(v->sample);
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(v->sample);
    if (!block || !desc) return nil;
    size_t count;
    int bytes;
    if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, 0, NULL, NULL, &count, &bytes)
        || bytes != 4 || count < 2) return nil;
    size_t length = CMBlockBufferGetDataLength(block);
    NSMutableData *data = [NSMutableData dataWithLength:length];
    if (CMBlockBufferCopyDataBytes(block, 0, length, data.mutableBytes)) return nil;
    uint8_t *p = data.mutableBytes;
    const uint8_t start[] = {0,0,0,1};
    BOOL key = NO;
    for (size_t offset = 0; offset < length;) {
        if (length - offset < 5) return nil;
        uint32_t n;
        memcpy(&n, p + offset, 4);
        n = ntohl(n);
        if (!n || n > length - offset - 4) return nil;
        key |= (p[offset + 4] & 31) == 5;
        memcpy(p + offset, start, 4);
        offset += 4 + n;
    }
    if (!length) return nil;
    uint16_t header[] = {htons(v->width), htons(v->height), 0xffff, htons(key)};
    NSMutableData *result = [NSMutableData dataWithBytes:header length:sizeof(header)];
    if (key) {
        for (size_t i = 0; i < count; ++i) {
            const uint8_t *param;
            size_t size;
            if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, i, &param, &size, NULL, NULL))
                return nil;
            [result appendBytes:start length:4];
            [result appendBytes:param length:size];
        }
    }
    [result appendData:data];
    return result;
}

static Video *prepare(Video **slot, size_t width, size_t height, uint32_t bps, uint32_t fps) {
    Video *v = *slot;
    if (!v || v->width != width || v->height != height) {
        dl_video_destroy(v);
        *slot = v = create(width, height);
        if (!v) return NULL;
    }
    if (v->bps != bps || v->fps != fps) {
        NSDictionary *rates = @{
            KEY(kVTCompressionPropertyKey_AverageBitRate): @(bps),
            KEY(kVTCompressionPropertyKey_ExpectedFrameRate): @(fps),
        };
        if (VTSessionSetProperties(v->session, (__bridge CFDictionaryRef)rates)) return NULL;
        v->bps = bps;
        v->fps = fps;
    }
    return v;
}

static CFDataRef compressFrame(Video *v, CVPixelBufferRef buffer, uint32_t fps, uint8_t forceKey) {
    NSDictionary *options = forceKey ? @{KEY(kVTEncodeFrameOptionKey_ForceKeyFrame): @YES} : nil;
    CMTime pts = CMClockGetTime(CMClockGetHostTimeClock());
    OSStatus status = VTCompressionSessionEncodeFrame(v->session, buffer, pts,
        CMTimeMake(1, (int32_t)fps), (__bridge CFDictionaryRef)options, NULL, NULL);
    // At most one outstanding callback. Never retain a pointer to Rust-owned pixels.
    if (status || VTCompressionSessionCompleteFrames(v->session, kCMTimeInvalid) || !v->sample)
        return NULL;
    NSData *data = packet(v);
    CFRelease(v->sample);
    v->sample = NULL;
    if (forceKey && (data.length < 8 || ((const uint8_t *)data.bytes)[7] != 1))
        return NULL;
    return (__bridge_retained CFDataRef)data;
}

// Crop only the last odd row/column for 4:2:0. Input stride includes the original width.
CFDataRef dl_video_encode(Video **slot, const uint8_t *pixels, size_t stride,
                          size_t width, size_t height, uint32_t bps, uint32_t fps, uint8_t forceKey) {
    width &= ~(size_t)1;
    height &= ~(size_t)1;
    if (!width || !height || !fps || !bps) return NULL;
    Video *v = prepare(slot, width, height, bps, fps);
    if (!v) return NULL;
    CVPixelBufferPoolRef pool = VTCompressionSessionGetPixelBufferPool(v->session);
    CVPixelBufferRef buffer;
    if (!pool || CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &buffer)) return NULL;
    if (CVPixelBufferLockBaseAddress(buffer, 0)) {
        CVPixelBufferRelease(buffer);
        return NULL;
    }
    uint8_t *dst = CVPixelBufferGetBaseAddress(buffer);
    size_t pitch = CVPixelBufferGetBytesPerRow(buffer);
    for (size_t i = 0; i < height; ++i)
        memcpy(dst + pitch * i, pixels + stride * i, width * 4);
    CVPixelBufferUnlockBaseAddress(buffer, 0);
    CFDataRef data = compressFrame(v, buffer, fps, forceKey);
    CVPixelBufferRelease(buffer);
    return data;
}

// Store a single newest frame. The callback never blocks waiting on encoding,
// network ACKs or a screen read. No callback receives a Rust pointer.
API_AVAILABLE(macos(12.3))
@interface DLScreenSink : NSObject <SCStreamOutput, SCStreamDelegate>
@property (atomic) BOOL stopped;
@property (nonatomic, strong) id latest;
@property (nonatomic) BOOL changed;
@end

@implementation DLScreenSink
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    self.stopped = YES;
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample
        ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
    NSArray *info = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSNumber *status = info.firstObject[SCStreamFrameInfoStatus];
    if (!status || (status.integerValue != SCFrameStatusComplete &&
                    status.integerValue != SCFrameStatusStarted)) return;
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    if (image) {
        @synchronized (self) { self.latest = (__bridge id)image; self.changed = YES; }
    }
}
// Keep one surface available for an IDR even when the desktop is static.
- (id)takeFrame:(BOOL)force {
    @synchronized (self) {
        if (!self.changed && !force) return nil;
        self.changed = NO;
        return self.latest;
    }
}
@end

API_AVAILABLE(macos(12.3))
@interface DLScreenReader : NSObject
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, strong) SCStreamConfiguration *config;
@property (nonatomic, strong) DLScreenSink *sink;
@property (nonatomic) NSTimeInterval firstDeadline;
@end

@implementation DLScreenReader
- (void)dealloc {
    [_stream stopCaptureWithCompletionHandler:nil];
}
@end

API_AVAILABLE(macos(12.3))
static DLScreenReader *openReader(CGDirectDisplayID displayID, size_t width, size_t height,
                                  uint32_t fps) {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block SCDisplay *display;
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *content, NSError *error) {
            for (SCDisplay *candidate in content.displays) {
                if (candidate.displayID == displayID) { display = candidate; break; }
            }
            dispatch_semaphore_signal(done);
        }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) || !display)
        return nil;
    DLScreenReader *reader = [DLScreenReader new];
    reader.sink = [DLScreenSink new];
    reader.config = [SCStreamConfiguration new];
    reader.config.width = width;
    reader.config.height = height;
    reader.config.pixelFormat = kCVPixelFormatType_32BGRA;
    reader.config.showsCursor = YES;
    reader.config.queueDepth = 3;
    reader.config.minimumFrameInterval = CMTimeMake(1, fps);
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:reader.config
                                               delegate:reader.sink];
    dispatch_queue_t queue = dispatch_queue_create("com.devlauncher.screen", DISPATCH_QUEUE_SERIAL);
    if (![stream addStreamOutput:reader.sink type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:NULL])
        return nil;
    reader.stream = stream;
    reader.firstDeadline = NSProcessInfo.processInfo.systemUptime + 1.5;
    DLScreenSink *sink = reader.sink;
    [stream startCaptureWithCompletionHandler:^(NSError *error) {
        if (error) sink.stopped = YES;
    }];
    return reader;
}

void dl_screen_destroy(CFTypeRef reader) {
    if (reader) CFRelease(reader);
}

// Empty data means no changed pixels yet. NULL requests legacy capture.
CFDataRef dl_screen_encode(CFTypeRef *handle, Video **slot, uint32_t displayID,
                           size_t width, size_t height, uint32_t bps, uint32_t fps, uint8_t forceKey) {
    if (@available(macOS 12.3, *)) {
        DLScreenReader *reader = (__bridge DLScreenReader *)*handle;
        if (!reader || reader.config.width != width || reader.config.height != height) {
            dl_screen_destroy(*handle);
            *handle = NULL;
            reader = openReader(displayID, width, height, fps);
            if (!reader) return NULL;
            *handle = CFBridgingRetain(reader);
        }
        DLScreenSink *sink = reader.sink;
        if (sink.stopped) return NULL;
        if (reader.config.minimumFrameInterval.timescale != fps) {
            reader.config.minimumFrameInterval = CMTimeMake(1, fps);
            [reader.stream updateConfiguration:reader.config completionHandler:^(NSError *error) {
                if (error) sink.stopped = YES;
            }];
        }
        __attribute__((objc_precise_lifetime)) id frame = [sink takeFrame:forceKey != 0];
        if (!frame) {
            if (reader.firstDeadline && NSProcessInfo.processInfo.systemUptime > reader.firstDeadline)
                return NULL;
            return CFBridgingRetain([NSData data]);
        }
        reader.firstDeadline = 0;
        CVPixelBufferRef buffer = (__bridge CVPixelBufferRef)frame;
        if (CVPixelBufferGetWidth(buffer) != width || CVPixelBufferGetHeight(buffer) != height)
            return NULL;
        Video *v = prepare(slot, width, height, bps, fps);
        return v ? compressFrame(v, buffer, fps, forceKey) : NULL;
    }
    return NULL;
}
