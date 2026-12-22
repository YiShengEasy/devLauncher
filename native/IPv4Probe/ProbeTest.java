package com.easyxuan.ipv4probe;

import java.net.*;
import java.io.*;
import java.util.*;

public final class ProbeTest {
    public static void main(String[] args) throws Exception {
        BufferedReader in=new BufferedReader(new InputStreamReader(System.in));
        byte[] key=Probe.random(12);
        List<InetSocketAddress> targets=new ArrayList<>();
        for (String ip:new String[]{"192.0.2.10","162.159.207.0"}) {
            targets.add(new InetSocketAddress(ip,3478));
            System.out.println(Probe.invite(targets,key));
            String code=in.readLine();
            if (!Probe.reply(code,key).equals(targets)) throw new AssertionError();
            try {
                Probe.reply(code,Probe.random(12));
                throw new AssertionError("bad key accepted");
            } catch (IllegalArgumentException expected) {}
        }
        byte[] tx=Probe.random(12);
        byte[] response=java.nio.ByteBuffer.allocate(32).putInt(0x0101000c).putInt(Probe.COOKIE)
            .put(tx).putInt(0x00200008).putShort((short)1).putShort((short)(3478^0x2112)).putInt(0xdf06ff80^Probe.COOKIE).array();
        if (!targets.get(0).equals(Probe.parse(response,32,tx)) || Probe.parse(response,32,Probe.random(12))!=null)
            throw new AssertionError("STUN transaction");
        try (DatagramSocket s=new DatagramSocket(0,InetAddress.getByName("127.0.0.1"))) {
            System.out.println(s.getLocalPort());
            int port=Integer.parseInt(in.readLine());
            List<InetSocketAddress> local=Collections.singletonList(new InetSocketAddress("127.0.0.1",port));
            Probe.Result rejected=Probe.measure(s,local,Probe.random(12),400);
            if (!rejected.times.isEmpty() || rejected.incoming!=0) throw new AssertionError("wrong key");
            Probe.Result r=Probe.measure(s,local,key,5000);
            if (r.times.size()<3 || r.incoming<3) throw new AssertionError(r.text());
            System.out.println("OK "+r.times.size());
        }
    }
}
