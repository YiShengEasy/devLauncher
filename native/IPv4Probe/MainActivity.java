package com.easyxuan.ipv4probe;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static native String runCheck(long handle, String ip, String ifname, String auth);
    private static native void cancelCheck();
    private static native String progress();

    private static final String[] IDS = {"udp", "rtc", "tcp", "relay"};
    private static final String[] NAMES = {"UDP 直连", "WebRTC 直连", "TCP 直连", "阿里云中转"};
    private static final int INK=0xff173041, GRAY=0xff51687a, TEAL=0xff006c60, DARK=0xff123848;
    private static final int LIGHT=0xffe0f5ef, WHITE=0xffffffff, BG=0xfff1f5f8;
    private static final Pattern CELLULAR_IF = Pattern.compile(
        "(?:rmnet(?:_data|_ipa|_mhi|_qmi)?|ccmni|pdp|vsnet|wwan|seth|mobile)[0-9]+");
    // An Activity can be recreated while the old worker is closing its sockets.
    private static final AtomicBoolean WORKER = new AtomicBoolean();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final LinearLayout[] rows = new LinearLayout[4];
    private final TextView[] labels = new TextView[4], samples = new TextView[4], latency = new TextView[4];
    private TextView status, headline, phone, mac, badge, stages, linkStats;
    private Button action;
    private EditText code;
    private ScrollView scroll;
    private SharedPreferences prefs;
    private ConnectivityManager cm;
    private Session current;
    private boolean ready;

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private GradientDrawable panel(int color,int corner) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(corner));
        return d;
    }

    private <T extends View> T add(LinearLayout parent,T child,int top) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1,-2);
        p.topMargin = dp(top);
        parent.addView(child,p);
        return child;
    }

    private LinearLayout box(LinearLayout parent,int top,int color,int pad) {
        LinearLayout b = add(parent,new LinearLayout(this),top);
        b.setOrientation(LinearLayout.VERTICAL);
        b.setPadding(dp(pad),dp(pad),dp(pad),dp(pad));
        b.setBackground(panel(color,17));
        return b;
    }

    private TextView text(LinearLayout parent,String caption,int size,int color,int top,boolean strong) {
        TextView t = add(parent,new TextView(this),top);
        t.setText(caption);
        t.setTextSize(size);
        t.setTextColor(color);
        t.setLineSpacing(dp(2),1);
        if (strong) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private TextView cell(LinearLayout row,String caption,float weight,int size,int color,boolean bold) {
        TextView t=text(row,caption,size,color,0,bold);
        t.setLayoutParams(new LinearLayout.LayoutParams(0,-2,weight));
        if (row.getChildCount()>1) t.setGravity(Gravity.END);
        return t;
    }

    private LinearLayout row(LinearLayout parent) {
        LinearLayout r=add(parent,new LinearLayout(this),2);
        r.setOrientation(LinearLayout.HORIZONTAL);
        r.setGravity(Gravity.CENTER_VERTICAL);
        r.setPadding(dp(9),dp(7),dp(9),dp(7));
        return r;
    }

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        prefs=getSharedPreferences("diagnostic",MODE_PRIVATE);
        cm=getSystemService(ConnectivityManager.class);
        scroll=new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setFitsSystemWindows(true);
        LinearLayout page=new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(18),dp(18),dp(18),dp(24));
        scroll.addView(page);
        setContentView(scroll);

        text(page,"DEVLAUNCHER     /     IPv4     2.2",12,TEAL,0,true);
        LinearLayout hero=box(page,12,DARK,17);
        badge=text(hero,"蜂窝网络",13,0xff9ae6d3,0,true);
        headline=text(hero,"内置连接实测",24,WHITE,6,true);
        status=text(hero,"关闭 Wi-Fi 和 VPN，确认手机显示 5G。Mac 后台会自动响应。",14,0xffd4e4ec,6,false);

        linkStats=text(hero,"",13,0xff9ae6d3,7,false);
        linkStats.setVisibility(View.GONE);

        code=add(page,new EditText(this),12);
        code.setBackground(panel(WHITE,12));
        code.setPadding(dp(15),dp(12),dp(15),dp(12));
        code.setHint("首次使用，输入 8 位诊断配对码");
        code.setHintTextColor(GRAY);
        code.setTextColor(INK);
        code.setTextSize(16);
        code.setSingleLine();
        code.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD);
        code.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8)});
        code.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        code.setSaveEnabled(false);
        code.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        code.setOnEditorActionListener((v,id,event)->{
            if (id!=EditorInfo.IME_ACTION_GO) return false;
            if (current==null && ready) begin();
            return true;
        });
        action=add(page,new Button(this),12);
        action.setMinHeight(dp(50));
        action.setTextSize(16);
        action.setTypeface(Typeface.DEFAULT_BOLD);
        action.setOnClickListener(v->{
            if (current!=null) current.abort("测试已取消。");
            else begin();
        });

        LinearLayout card=box(page,14,WHITE,9);
        LinearLayout h=row(card);
        cell(h,"测速线路",1.6f,12,GRAY,true);
        cell(h,"近 5 秒\n回声数",0.7f,12,GRAY,true);
        cell(h,"往返延迟",1,12,GRAY,true);
        for(int i=0;i<IDS.length;i++) {
            rows[i]=row(card);
            labels[i]=cell(rows[i],NAMES[i],1.6f,14,INK,true);
            samples[i]=cell(rows[i],"—",0.7f,14,GRAY,false);
            latency[i]=cell(rows[i],"—",1,14,INK,true);
        }
        text(card,"高亮表示测速最快的可用线路。顶部显示实际收到确认的状态通道。",12,GRAY,6,false);
        stages=text(card,"",13,GRAY,6,false);
        stages.setVisibility(View.GONE);
        LinearLayout nat=box(page,12,WHITE,16);
        text(nat,"NAT 映射与入站对照",15,INK,0,true);
        phone=text(nat,"手机   待检测",14,INK,7,false);
        mac=text(nat,"Mac    待检测",14,INK,6,false);
        text(nat,"对照只检查设备能否收到阿里云另一端口的包。手机与 Mac 是否直连，请看上方直连线路的回声。",12,GRAY,9,false);
        text(page,"请保持应用在前台。阿里云与 Cloudflare 的 STUN 服务会看到公网地址和端口。测试只发送诊断数据。",12,GRAY,13,false);

        try {
            System.loadLibrary("directcheck");
            ready=true;
        } catch (UnsatisfiedLinkError e) {
            headline.setText("无法加载诊断组件");
            status.setText("请确认设备支持此安装包，再重新安装。");
        }
        controls();
    }

    private String credential() {
        String value=prefs.getString("token","");
        return value.matches("[0-9a-fA-F]{64}") ? value : "";
    }

    private void saveCredential(JSONObject data) {
        String t=data.optString("token","");
        if (data.optBoolean("unpair")) prefs.edit().remove("token").apply();
        else if (t.matches("[0-9a-fA-F]{64}") && !t.equals(credential())) prefs.edit().putString("token",t).apply();
    }

    private void controls() {
        boolean running=current!=null, paired=!credential().isEmpty();
        code.setVisibility(ready && !running && !paired ? View.VISIBLE : View.GONE);
        action.setEnabled(ready);
        action.setText(!ready ? "组件不可用" : running ? "停止测试" : paired ? "一键诊断" : "配对并开始诊断");
        action.setTextColor(running ? TEAL : WHITE);
        action.setBackground(panel(running ? LIGHT : TEAL,12));
        if (!running) badge.setText(paired ? "蜂窝网络   ·   已配对" : "蜂窝网络   ·   首次配对");
    }

    private static final class Path {
        final Network network;
        final String ip, iface;
        Path(Network network,String ip,String iface) { this.network=network; this.ip=ip; this.iface=iface; }
        boolean matches(Path other) {
            return other!=null && network.equals(other.network) && ip.equals(other.ip) && iface.equals(other.iface);
        }
    }

    private static boolean allowed(NetworkCapabilities c) {
        return c!=null && c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
            && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            && !c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
            && !c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    private static Path path(Network n,LinkProperties lp) {
        if (n==null || lp==null || lp.getInterfaceName()==null ||
            !CELLULAR_IF.matcher(lp.getInterfaceName()).matches()) return null;
        // Only the base link may supply an IPv4 address. Stacked CLAT paths
        // represent translated IPv6 networks, not the requested native IPv4.
        for (LinkAddress a : lp.getLinkAddresses()) {
            InetAddress ip=a.getAddress();
            if (ip instanceof Inet4Address && !ip.isAnyLocalAddress() && !ip.isLoopbackAddress()
                    && !ip.isLinkLocalAddress() && !ip.isMulticastAddress()
                    && !ip.getHostAddress().startsWith("192.0.0.")) {
                return new Path(n,ip.getHostAddress(),lp.getInterfaceName());
            }
        }
        return null;
    }

    private Path activePath() {
        Network n=cm.getActiveNetwork();
        if (n==null || !allowed(cm.getNetworkCapabilities(n))) return null;
        return path(n,cm.getLinkProperties(n));
    }

    private void begin() {
        String saved=credential();
        String auth=saved.isEmpty() ? code.getText().toString().trim() : saved;
        if (saved.isEmpty() && !auth.matches("[0-9]{8}")) {
            code.setError("请输入 8 位数字");
            code.requestFocus();
            return;
        }
        Path p=activePath();
        if (p==null) {
            headline.setText("未找到可用的蜂窝 IPv4");
            status.setText("请关闭 Wi-Fi 和 VPN，确认移动数据可用。仅 IPv6、转换接口或无法识别的网卡不会参与测试。");
            return;
        }
        if (!WORKER.compareAndSet(false,true)) {
            status.setText("上轮连接正在关闭，请稍后重试。");
            return;
        }
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(code.getWindowToken(),0);
        code.setText("");
        current=new Session(p);
        controls();
        show(new JSONObject(),false);
        scroll.scrollTo(0,0);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        current.start(auth);
    }

    private void show(JSONObject data, boolean done) {
        JSONObject routes=data.optJSONObject("routes");
        JSONObject progress=data.optJSONObject("stages");
        StringBuilder details=new StringBuilder();
        int best=-1;
        String error=data.optString("error","");
        for (int i=0;i<IDS.length;i++) {
            JSONObject r=routes==null ? null : routes.optJSONObject(IDS[i]);
            int count=r==null ? 0 : r.optInt("n");
            double ms=r==null ? 0 : r.optDouble("ms",0);
            boolean measured=count>0 && ms>0 && Double.isFinite(ms);
            boolean usable=measured && count>=3;
            if (i<3 && !usable && progress!=null && !progress.isNull(IDS[i])) {
                String stage=progress.optString(IDS[i],"").trim();
                if (!stage.isEmpty()) {
                    if (details.length()>0) details.append('\n');
                    details.append(NAMES[i]).append("  ·  ").append(stage);
                }
            }
            boolean winner=usable && error.isEmpty() && IDS[i].equals(data.optString("best"));
            if (winner) best=i;
            rows[i].setBackground(winner ? panel(LIGHT,9) : null);
            labels[i].setTextColor(winner ? TEAL : INK);
            samples[i].setText(count>0 || done ? String.valueOf(count) : "—");
            latency[i].setText(measured ? (ms<1 ? "<1 ms" : String.format(Locale.ROOT,"%.0f ms",ms)) : "—");
            latency[i].setTextColor(winner ? TEAL : INK);
        }
        stages.setText(details.toString());
        stages.setVisibility(details.length()>0 ? View.VISIBLE : View.GONE);
        String mobile=data.optString("phone",""), desktop=data.optString("mac","");
        String empty=done ? "无结果" : "等待结果";
        phone.setText("手机\n"+(mobile.isEmpty() ? empty : mobile));
        mac.setText("Mac\n"+(desktop.isEmpty() ? empty : desktop));
        int left=data.optInt("remaining",0);
        if (!done) badge.setText("蜂窝 IPv4   ·   "+(left>0 ? "剩余约 "+left+" 秒" : "正在连接"));
        JSONObject link=data.optJSONObject("link");
        int acks=link==null ? 0 : Math.max(0,link.optInt("acks"));
        int confirmed=-1;
        if (acks>0 && error.isEmpty()) {
            for (int i=0;i<IDS.length;i++) {
                if (IDS[i].equals(link.optString("path"))) confirmed=i;
            }
        }
        if (acks>0) {
            double ms=link.optDouble("ms",0);
            String delay=ms>0 && Double.isFinite(ms) ? (ms<1 ? "<1 ms" : String.format(Locale.ROOT,"%.0f ms",ms)) : "—";
            linkStats.setText("上次往返 "+delay+"   ·   累计确认 "+acks+" 次"
                +"\n切换 "+Math.max(0,link.optInt("switches"))+" 次   ·   Mac 已发 "+Math.max(0,link.optInt("peerSent"))+" 轮 UDP 探测");
        }
        linkStats.setVisibility(acks>0 && error.isEmpty() ? View.VISIBLE : View.GONE);
        if (!error.isEmpty()) {
            headline.setText("本轮未完成");
            status.setText(error);
            return;
        }
        if (confirmed>=0) {
            headline.setText((done ? "结束时" : "当前")+" · "+NAMES[confirmed]);
            status.setText(best>=0 && best!=confirmed
                ? "测速最快的是"+NAMES[best]+"，状态通道最近通过"+NAMES[confirmed]+"收到确认。"
                : "手机和 Mac 已通过"+NAMES[confirmed]+"交换状态。");
        } else {
            headline.setText(done ? "结束时暂无通道确认" : "等待通道确认");
            String message=data.optString("status","");
            if (best>=0) status.setText("测速最快的是"+NAMES[best]+"，但状态通道暂无近期确认。");
            else if (done) status.setText("请确认 Mac 后台已更新并在线，然后重试。");
            else status.setText(message.isEmpty() ? "正在联系 Mac 后台，请保持前台运行。" : message);
        }
    }

    private final class Session extends ConnectivityManager.NetworkCallback implements Runnable {
        private final Path source;
        private final long started=SystemClock.elapsedRealtime();
        private volatile boolean aborted;
        private boolean registered;
        Session(Path p) { source=p; }
        void start(String auth) {
            try {
                cm.registerDefaultNetworkCallback(this,ui);
                registered=true;
            } catch (RuntimeException e) {
                aborted=true;
                headline.setText("诊断未开始");
                status.setText("无法监听网络切换，请重试。");
                complete(null);
                return;
            }
            new Thread(()->{
                JSONObject data=null;
                try {
                    if (!aborted && source.matches(activePath())) {
                        String raw=runCheck(source.network.getNetworkHandle(),source.ip,source.iface,auth);
                        if (raw!=null) data=new JSONObject(raw);
                    }
                } catch (JSONException | RuntimeException | UnsatisfiedLinkError ignored) {
                    // Never expose native output, credentials or socket addresses.
                } finally {
                    JSONObject result=data;
                    ui.post(()->complete(result));
                }
            },"diagnostic-worker").start();
            ui.postDelayed(this,500);
        }
        @Override public void run() {
            if (current!=this) return;
            if (aborted) {
                // Also cover cancellation racing with the native entry point.
                if (WORKER.get()) { cancelCheck(); ui.postDelayed(this,250); }
                return;
            }
            if (!source.matches(activePath())) { changed(); return; }
            if (SystemClock.elapsedRealtime()-started>60000) { abort("本轮已超时，请重试。"); return; }
            try {
                String raw=progress();
                if (raw!=null && !raw.isEmpty()) {
                    JSONObject data=new JSONObject(raw);
                    saveCredential(data);
                    show(data,false);
                }
            } catch (JSONException | RuntimeException ignored) { /* next snapshot */ }
            ui.postDelayed(this,500);
        }
        @Override public void onAvailable(Network n) { if (!source.network.equals(n)) changed(); }
        @Override public void onLost(Network n) { if (source.network.equals(n)) changed(); }
        @Override public void onCapabilitiesChanged(Network n,NetworkCapabilities caps) {
            if (source.network.equals(n) && !allowed(caps)) changed();
        }
        @Override public void onLinkPropertiesChanged(Network n,LinkProperties lp) {
            if (source.network.equals(n) && !source.matches(path(n,lp))) changed();
        }
        private void changed() { abort("蜂窝网络或 IPv4 已变化，请在网络稳定后重新测试。"); }
        private void detach() {
            if (registered) cm.unregisterNetworkCallback(this);
            registered=false;
            ui.removeCallbacks(this);
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        private void abort(String reason) {
            if (current!=this || aborted) return;
            aborted=true;
            detach();
            cancelCheck();
            action.setText("正在停止…"); action.setEnabled(false);
            linkStats.setVisibility(View.GONE);
            headline.setText("已停止诊断"); status.setText(reason);
            ui.postDelayed(this,250);
        }
        private void complete(JSONObject result) {
            WORKER.set(false);
            if (current!=this) return;
            if (result!=null) saveCredential(result);
            if (!aborted && !source.matches(activePath())) changed();
            detach();
            current=null;
            controls();
            if (aborted) return;
            if (result==null) {
                headline.setText("诊断已中断");
                status.setText("请检查蜂窝网络后重新测试。");
            } else show(result,true);
        }
    }

    @Override protected void onStop() {
        if (current!=null) current.abort("应用离开前台，本轮测试已取消。");
        super.onStop();
    }
}
