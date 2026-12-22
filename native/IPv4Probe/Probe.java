package com.easyxuan.ipv4probe;

import java.net.*;
import java.nio.ByteBuffer;
import java.security.*;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

// Pure Java so the same wire format and UDP round trip can be tested on a JVM.
final class Probe {
    static final String ABC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    static final int COOKIE = 0x2112a442;
    static final SecureRandom random = new SecureRandom();
    static byte[] random(int size) {
        byte[] bytes = new byte[size];
        random.nextBytes(bytes);
        return bytes;
    }
    static String encode(byte[] bytes) {
        StringBuilder out = new StringBuilder();
        int bits=0, left=0;
        for (byte b: bytes) {
            bits=(bits<<8)|(b&255);
            left+=8;
            while (left>=5) {
                left-=5;
                out.append(ABC.charAt((bits>>>left)&31));
            }
        }
        if (left>0) out.append(ABC.charAt((bits<<(5-left))&31));
        return out.toString().replaceAll("(.{4})(?=.)","$1 ");
    }
    static byte[] decode(String code) {
        String s=code.toUpperCase(Locale.ROOT).replaceAll("[\\s-]","").replace('O','0').replace('I','1').replace('L','1');
        if (s.length()!=23 && s.length()!=32) throw new IllegalArgumentException();
        ByteBuffer out=ByteBuffer.allocate(s.length()*5/8);
        int bits=0, left=0;
        for (char ch:s.toCharArray()) {
            int n=ABC.indexOf(ch);
            if (n<0) throw new IllegalArgumentException();
            bits=(bits<<5)|n;
            left+=5;
            if (left>=8) {
                left-=8;
                out.put((byte)(bits>>>left));
            }
        }
        if ((bits&((1<<left)-1))!=0) throw new IllegalArgumentException();
        return out.array();
    }
    static byte[] tag(byte[] key,byte[] body,int n) throws Exception {
        Mac h=Mac.getInstance("HmacSHA256");
        h.init(new SecretKeySpec(key,"HmacSHA256"));
        return Arrays.copyOf(h.doFinal(body),n);
    }
    static boolean public4(InetAddress ip) {
        if (!(ip instanceof Inet4Address) || ip.isSiteLocalAddress() || ip.isLinkLocalAddress() || ip.isLoopbackAddress()) return false;
        byte[] b=ip.getAddress();
        int x=b[0]&255,y=b[1]&255,z=b[2]&255;
        return x>0 && x<224 && !(x==100 && y>=64 && y<=127) &&
            !(x==192 && (y==0 || y==88 && z==99)) &&
            !(x==198 && (y==18 || y==19 || y==51 && z==100)) && !(x==203 && y==0 && z==113);
    }
    static InetSocketAddress address(byte[] ip,int port) throws Exception {
        InetAddress a=InetAddress.getByAddress(ip);
        if (!public4(a) || port<1024) throw new IllegalArgumentException();
        return new InetSocketAddress(a,port);
    }
    static InetSocketAddress parse(byte[] data,int len,byte[] id) throws Exception {
        if (len<20 || len%4!=0) return null;
        ByteBuffer in=ByteBuffer.wrap(data,0,len);
        if (in.getShort()!=0x101 || (in.getShort()&65535)!=len-20 || in.getInt()!=COOKIE) return null;
        byte[] tx=new byte[12];
        in.get(tx);
        if (!Arrays.equals(tx,id)) return null;
        while (in.remaining()>=4) {
            int type=in.getShort()&65535, size=in.getShort()&65535, padded=(size+3)&~3;
            if (padded>in.remaining()) return null;
            int pos=in.position();
            if (type==32 && size==8 && in.getShort()==1) {
                int port=(in.getShort()&65535)^(COOKIE>>>16);
                return address(ByteBuffer.allocate(4).putInt(in.getInt()^COOKIE).array(),port);
            }
            in.position(pos+padded);
        }
        return null;
    }
    static long now() { return System.nanoTime()/1000000L; }
    static void send(DatagramSocket s,byte[] msg,InetSocketAddress to) throws Exception {
        s.send(new DatagramPacket(msg,msg.length,to));
    }
    static InetSocketAddress[] discover(DatagramSocket s) throws Exception {
        InetSocketAddress[] servers={new InetSocketAddress("192.0.2.10",3478),new InetSocketAddress("162.159.207.0",3478)};
        InetSocketAddress[] out=new InetSocketAddress[2];
        byte[][] tx={random(12),random(12)};
        for (int wait:new int[]{350,650,1100}) {
            for (int i=0;i<2;i++) if (out[i]==null)
                send(s,ByteBuffer.allocate(20).putInt(0x00010000).putInt(COOKIE).put(tx[i]).array(),servers[i]);
            long end=now()+wait;
            while (now()<end && (out[0]==null || out[1]==null)) {
                s.setSoTimeout((int)Math.max(1,end-now()));
                DatagramPacket p=new DatagramPacket(new byte[1024],1024);
                try { s.receive(p); } catch (SocketTimeoutException timeout) { break; }
                for (int i=0;i<2;i++) if (servers[i].equals(p.getSocketAddress()))
                    out[i]=parse(p.getData(),p.getLength(),tx[i]);
            }
        }
        return out;
    }
    static List<InetSocketAddress> unique(InetSocketAddress[] found) {
        List<InetSocketAddress> list=new ArrayList<>();
        for (InetSocketAddress a:found) if (a!=null && !list.contains(a)) list.add(a);
        return list;
    }
    static String summary(InetSocketAddress[] a) {
        if (a[0]==null && a[1]==null) return "两个 STUN 目标均未返回可用 IPv4";
        if (a[0]==null || a[1]==null) return "仅一个 STUN 目标返回 IPv4";
        if (a[0].equals(a[1])) return "两个目标的公网地址和端口相同";
        return a[0].getAddress().equals(a[1].getAddress()) ? "同一套接字对不同目标的公网端口不同" : "两个目标的公网 IPv4 不同";
    }
    static String invite(List<InetSocketAddress> endpoints,byte[] key) throws Exception {
        ByteBuffer b=ByteBuffer.allocate(6*endpoints.size()+12);
        for (InetSocketAddress a:endpoints) b.put(a.getAddress().getAddress()).putShort((short)a.getPort());
        b.put(key);
        byte[] body=b.array();
        return encode(ByteBuffer.allocate(body.length+2).put(body).put(MessageDigest.getInstance("SHA-256").digest(body),0,2).array());
    }
    static List<InetSocketAddress> reply(String code, byte[] key) throws Exception {
        byte[] all=decode(code);
        int n=all.length-8;
        if (!MessageDigest.isEqual(tag(key,Arrays.copyOf(all,n),8),Arrays.copyOfRange(all,n,all.length)))
            throw new IllegalArgumentException();
        ByteBuffer b=ByteBuffer.wrap(all,0,n);
        List<InetSocketAddress> endpoints=new ArrayList<>();
        while (b.hasRemaining()) {
            byte[] ip=new byte[4];
            b.get(ip);
            endpoints.add(address(ip,b.getShort()&65535));
        }
        return endpoints;
    }
    static byte[] message(byte[] key,char kind,int seq) throws Exception {
        byte[] data=ByteBuffer.allocate(8).putInt(0x444c3100|kind).putInt(seq).array();
        return ByteBuffer.allocate(24).put(data).put(tag(key,data,16)).array();
    }
    static final class Result {
        int sent,incoming;
        final ArrayList<Long> times=new ArrayList<>();
        String text() {
            Collections.sort(times);
            return (times.size()>=3 ? "IPv4 直连已验证" : times.size()>0 ? "收到回声，稳定性不足" : "未验证双向直连")
                + "\n手机已发 " +sent+" 轮，收到 "+times.size()+" 次有效回声"
                + (times.isEmpty() ? "" : "\n往返中位数 "+times.get(times.size()/2)+" ms")
                + "\n收到 Mac 主动请求 "+incoming+" 次";
        }
    }
    // Only authenticated responses to our own fresh probes count. No relay.
    static Result measure(DatagramSocket s, List<InetSocketAddress> targets, byte[] key, int duration) throws Exception {
        Result r=new Result();
        Map<Integer,Long> pending=new HashMap<>();
        long end=now()+duration, next=0;
        InetSocketAddress learned=null;
        s.setSoTimeout(70);
        while (now()<end && r.times.size()<12) {
            if (now()>=next) {
                int seq=random.nextInt();
                byte[] req=message(key,'P',seq);
                pending.put(seq,now());
                if (learned==null) { for (InetSocketAddress a:targets) send(s,req,a); }
                else send(s,req,learned);
                next=now()+250;
                r.sent++;
            }
            DatagramPacket p=new DatagramPacket(new byte[128],128);
            try { s.receive(p); } catch (SocketTimeoutException timeout) { continue; }
            if (p.getLength()!=24) continue;
            ByteBuffer in=ByteBuffer.wrap(p.getData());
            int kind=in.getInt(), seq=in.getInt();
            if (kind!=0x444c314d && kind!=0x444c3141) continue;
            if (!MessageDigest.isEqual(message(key,(char)(kind&255),seq),Arrays.copyOf(p.getData(),24))) continue;
            InetSocketAddress src=(InetSocketAddress)p.getSocketAddress();
            if (!targets.contains(src) && (!public4(src.getAddress()) || src.getPort()<1024)) continue;
            if (kind==0x444c314d) {
                r.incoming++;
                send(s,message(key,'B',seq),src);
                if (learned==null) learned=src;
            } else {
                Long start=pending.remove(seq);
                if (start!=null) { r.times.add(now()-start); learned=src; }
            }
        }
        return r;
    }
}
