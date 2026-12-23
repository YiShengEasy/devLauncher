package main

/*
#cgo LDFLAGS: -landroid
#include <jni.h>
#include <android/multinetwork.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
static int bind_cell(long long handle,int fd) {
 if (android_setsocknetwork((net_handle_t)handle,fd))return errno ? errno : EINVAL;
 return 0;
}
static char *asText(JNIEnv *e,jstring s){
 const char *text=(*e)->GetStringUTFChars(e,s,0);
 if (!text) return NULL;
 char *out=strdup(text);
 (*e)->ReleaseStringUTFChars(e,s,text);return out;
}
static jstring javaText(JNIEnv *e,const char *s){return (*e)->NewStringUTF(e,s);}
*/
import "C"
import (
	"context"
	"example.invalid/devlauncher/physical-rtc/diag"
	"encoding/json"
	"net"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var guard sync.Mutex
var latest diag.Report
var stop context.CancelFunc

func set(r diag.Report) { guard.Lock(); latest = r; guard.Unlock() }
func enc(e *C.JNIEnv, r diag.Report) C.jstring {
	v, _ := json.Marshal(r)
	p := C.CString(string(v))
	defer C.free(unsafe.Pointer(p))
	return C.javaText(e, p)
}
func text(e *C.JNIEnv, s C.jstring) string {
	p := C.asText(e, s)
	if p == nil {
		return ""
	}
	defer C.free(unsafe.Pointer(p))
	return C.GoString(p)
}

//export Java_com_easyxuan_ipv4probe_MainActivity_runCheck
func Java_com_easyxuan_ipv4probe_MainActivity_runCheck(e *C.JNIEnv, cl C.jclass, h C.jlong, ip, iface, auth C.jstring, prefix C.jint, network C.jstring) C.jstring {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ctx, cancel := context.WithTimeout(context.Background(), 95*time.Second)
	guard.Lock()
	latest = diag.Report{}
	stop = cancel
	guard.Unlock()
	defer func() { cancel(); guard.Lock(); stop = nil; guard.Unlock() }()
	bindFD := func(fd int) error {
		if h == 0 {
			return syscall.EINVAL
		}
		if x := C.bind_cell(C.longlong(h), C.int(fd)); x != 0 {
			return syscall.Errno(x)
		}
		return nil
	}
	b := diag.Bind{Prefix: int(prefix), Network: text(e, network), IP: net.ParseIP(text(e, ip)).To4(), Interface: text(e, iface), Control: func(network, _ string, c syscall.RawConn) error {
		if h == 0 || (network != "udp4" && network != "tcp4") {
			return syscall.EINVAL
		}
		var err error
		if e := c.Control(func(fd uintptr) {
			err = bindFD(int(fd))
		}); e != nil {
			return e
		}
		return err
	}}
	result := diag.Check(ctx, b, text(e, auth), true, set)
	set(result)
	return enc(e, result)
}

//export Java_com_easyxuan_ipv4probe_MainActivity_progress
func Java_com_easyxuan_ipv4probe_MainActivity_progress(e *C.JNIEnv, cl C.jclass) C.jstring {
	guard.Lock()
	v := latest
	guard.Unlock()
	return enc(e, v)
}

//export Java_com_easyxuan_ipv4probe_MainActivity_cancelCheck
func Java_com_easyxuan_ipv4probe_MainActivity_cancelCheck(e *C.JNIEnv, cl C.jclass) {
	guard.Lock()
	if stop != nil {
		stop()
	}
	guard.Unlock()
}
func main() {}
