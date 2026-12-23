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
    private static native String runCheck(long handle, String ip, String ifname, String auth,
                                           int prefix, String network);
    private static native void cancelCheck();
    private static native String progress();

    // The negotiated duration comes from the native worker. Allow time for
    // pairing, clock sync, 60 seconds of measurements and socket teardown.
    private static final long FOREGROUND_LIMIT_MS = 100_000L;
    private static final String[] IDS = {"lan", "udp", "rtc", "tcp", "relay"};
    private static final String[] NAMES = {"局域网 UDP", "公网 UDP", "公网 WebRTC", "公网 TCP", "阿里云中转"};
    private static final int INK=0xff173041, GRAY=0xff51687a, TEAL=0xff006c60, DARK=0xff123848;
    private static final int LIGHT=0xffe0f5ef, WHITE=0xffffffff, BG=0xfff1f5f8;
    private static final Pattern CELLULAR_IF = Pattern.compile(
        "(?:rmnet(?:_data|_ipa|_mhi|_qmi)?|ccmni|pdp|vsnet|wwan|seth|mobile)[0-9]+");
    private static final Pattern WIFI_IF = Pattern.compile("(?:wlan|wifi|swlan)[0-9]+");
    // An Activity can be recreated while the old worker is closing its sockets.
    private static final AtomicBoolean WORKER = new AtomicBoolean();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final LinearLayout[] rows = new LinearLayout[IDS.length];
    private final TextView[] labels = new TextView[IDS.length], samples = new TextView[IDS.length], latency = new TextView[IDS.length];
    private TextView status, headline, phone, mac, badge, stages, linkStats;
    private LinearLayout diagnosis;
    private TextView lanResult, publicResult, udpCounts, reason, gateway;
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

        text(page,"DEVLAUNCHER     /     IPv4     3.2",12,TEAL,0,true);
        LinearLayout hero=box(page,12,DARK,17);
        badge=text(hero,"网络检测",13,0xff9ae6d3,0,true);
        headline=text(hero,"IPv4 直连诊断",24,WHITE,6,true);
        status=text(hero,"可用家庭 Wi-Fi 或蜂窝网络。Mac 自动响应，请保持前台约 70 秒。旧版服务约需 30 秒。",14,0xffd4e4ec,6,false);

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

        diagnosis=box(page,14,WHITE,16);
        text(diagnosis,"本轮直连验证",14,INK,0,true);
        publicResult=text(diagnosis,"",16,GRAY,8,true);
        lanResult=text(diagnosis,"",16,GRAY,5,true);
        udpCounts=text(diagnosis,"",13,GRAY,7,false);
        reason=text(diagnosis,"",13,GRAY,6,false);
        diagnosis.setVisibility(View.GONE);

        LinearLayout card=box(page,12,WHITE,9);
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
        gateway=text(nat,"",13,GRAY,7,false);
        gateway.setVisibility(View.GONE);
        text(nat,"入站对照只检查设备能否收到阿里云另一端口的包。映射结果无法单独证明两端直连。",12,GRAY,9,false);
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
        if (!running) badge.setText(paired ? "已配对" : "首次配对");
    }

    private static final class Path {
        final Network network;
        final String ip, iface;
        final int prefix;
        final boolean wifi;
        String label() { return wifi ? "Wi-Fi" : "蜂窝网络"; }
        String transport() { return wifi ? "wifi" : "cellular"; }
        Path(Network network,String ip,String iface,int prefix,boolean wifi) {
            this.network=network; this.ip=ip; this.iface=iface;
            this.prefix=prefix; this.wifi=wifi;
        }
        boolean matches(Path other) {
            return other!=null && network.equals(other.network) && ip.equals(other.ip) && iface.equals(other.iface)
                && prefix==other.prefix && wifi==other.wifi;
        }
    }

    private static boolean allowed(NetworkCapabilities c) {
        return c!=null && (c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                ^ c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI))
            && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            && !c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    private static Path path(Network n,LinkProperties lp,NetworkCapabilities caps) {
        if (n==null || !allowed(caps) || lp==null || lp.getInterfaceName()==null) return null;
        boolean wifi=caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
        Pattern accepted=wifi ? WIFI_IF : CELLULAR_IF;
        if (!accepted.matcher(lp.getInterfaceName()).matches()) return null;
        // Only the base link may supply an IPv4 address. Stacked CLAT paths
        // represent translated IPv6 networks, not the requested native IPv4.
        for (LinkAddress a : lp.getLinkAddresses()) {
            InetAddress ip=a.getAddress();
            if (ip instanceof Inet4Address && !ip.isAnyLocalAddress() && !ip.isLoopbackAddress()
                    && !ip.isLinkLocalAddress() && !ip.isMulticastAddress()
                    && !ip.getHostAddress().startsWith("192.0.0.")) {
                return new Path(n,ip.getHostAddress(),lp.getInterfaceName(),a.getPrefixLength(),wifi);
            }
        }
        return null;
    }

    private Path activePath() {
        Network n=cm.getActiveNetwork();
        return n==null ? null : path(n,cm.getLinkProperties(n),cm.getNetworkCapabilities(n));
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
            show(new JSONObject(),false);
            badge.setText("网络不可用");
            headline.setText("未找到可用的物理 IPv4");
            status.setText("请关闭 VPN，确认 Wi-Fi 或移动数据可用。仅 IPv6、转换接口或无法识别的网卡不会参与测试。");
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

    private static String count(JSONObject data,String field) {
        int value=data.optInt(field,-1);
        return value<0 ? "—" : String.valueOf(value);
    }

    private static String lanObservation(String state,boolean done) {
        switch (state) {
            case "different": return "公网出口不同，同网情况未判定";
            case "offlink": return "无匹配的本地候选地址";
            case "checking": if (!done) return "验证中"; break;
            case "unverified": return "未验证通过";
        }
        return "未判定";
    }

    private static String gatewayObservation(String state) {
        switch (state) {
            case "verified": return "临时映射与实测出口一致";
            case "mismatch": return "临时映射与实测出口不一致";
            case "nonpublic": return "网关报告的外部地址为非公网地址";
            case "unavailable": return "未取得可用的临时映射";
            default: return "未判定";
        }
    }

    private static String mappingObservation(String state) {
        switch (state) {
            case "same": return "同一 IP 的不同端口看到相同映射";
            case "changed": return "更换目标端口时映射改变，复测原端口映射稳定";
            case "drift": return "复测原端口时映射也改变，无法单独归因于目标端口";
            default: return "对照未完成";
        }
    }

    private static String tcpObservation(String state) {
        switch (state) {
            case "connected": return "连接建立";
            case "refused": return "连接被拒绝";
            case "reset": return "连接被重置";
            case "timeout": return "连接超时";
            case "unreachable": return "目标不可达";
            case "in_use": return "本地地址或端口被占用";
            case "no_address": return "本地地址不可用";
            case "denied": return "系统拒绝访问";
            case "source_changed": return "本地地址或端口改变";
            case "cancelled": return "连接已取消";
            case "other": return "连接失败，原因未判定";
            default: return "";
        }
    }

    private static String publicHint(JSONObject data) {
        if (data.optInt("udpPublicIn")>0) {
            return "已收到公网 UDP 包，但未验证本机发起的往返。";
        }
        if (data.optInt("sent")<=0) {
            return "原因未判定，未确认手机发出 UDP 探测。请查看下方连接阶段。";
        }
        if ("drift".equals(data.optString("mappingCheck"))) {
            return "复测同一目标时手机映射也有变化，已交换的地址或端口可能失效。";
        }
        if ("changed".equals(data.optString("mappingCheck"))) {
            return "手机更换目标端口时映射改变，向 Mac 发包时的映射可能与交换值不同。";
        }
        String mapping=data.optString("phone","")+" "+data.optString("mac","");
        if (mapping.contains("目标变化时") || mapping.contains("主动联系后端口改变")) {
            return "不同目标的出口地址或端口有变化，可能影响公网 UDP 回包。";
        }
        if (mapping.contains("仅主动联系后可达")) {
            return "异端口对照只能在主动发包后收到回应，可能存在入站过滤。";
        }
        return "原因未判定。现有回声和映射结果不足以定位公网直连受阻的位置。";
    }

    // Keep a successful observation for this run even after the route ages
    // out of the five-second ranking. Only a verified round trip counts.
    private void showDiagnosis(JSONObject data,boolean done,boolean lanEcho,boolean publicEcho) {
        gateway.setVisibility(data.has("gateway") ? View.VISIBLE : View.GONE);
        gateway.setText("Mac 网关   "+gatewayObservation(data.optString("gateway","")));
        if (current==null || (!data.has("lan") && data.optJSONObject("routes")==null)) {
            diagnosis.setVisibility(View.GONE);
            return;
        }
        diagnosis.setVisibility(View.VISIBLE);
        String lan=data.optString("lan","");
        current.sawLan |= lanEcho || data.optInt("udpLanEcho")>0 || "verified".equals(lan);
        current.sawPublic |= publicEcho || data.optInt("udpPublicEcho")>0;
        lanResult.setText("局域网   "+(current.sawLan ? "直连已验证" : lanObservation(lan,done)));
        lanResult.setTextColor(current.sawLan ? TEAL : GRAY);
        publicResult.setText("公网   "+(current.sawPublic ? "直连已验证" : done ? "未验证直连" : "验证中"));
        publicResult.setTextColor(current.sawPublic ? TEAL : GRAY);
        int other=data.optInt("udpOtherSource");
        udpCounts.setText("UDP 累计收包 / 有效回声"
            +"\n公网 "+count(data,"udpPublicIn")+" / "+count(data,"udpPublicEcho")
            +"     局域网 "+count(data,"udpLanIn")+" / "+count(data,"udpLanEcho")
            +(other>0 ? "\n其他来源收包 "+other+" 次，未计入直连。" : ""));
        if (done && !current.sawPublic) {
            reason.setText(publicHint(data));
        } else if (current.sawPublic || current.sawLan) {
            reason.setText("本轮曾验证直连。当前可用线路以测速和通道确认为准。");
        } else {
            reason.setText("按有效往返判定直连，仅收到请求仍需验证回声。");
        }
    }

    private void show(JSONObject data, boolean done) {
        JSONObject routes=data.optJSONObject("routes");
        JSONObject progress=data.optJSONObject("stages");
        StringBuilder details=new StringBuilder();
        int best=-1;
        boolean lanEcho=false, publicEcho=false;
        String error=data.optString("error","");
        for (int i=0;i<IDS.length;i++) {
            JSONObject r=routes==null ? null : routes.optJSONObject(IDS[i]);
            int count=r==null ? 0 : r.optInt("n");
            double ms=r==null ? 0 : r.optDouble("ms",0);
            boolean measured=count>0 && ms>0 && Double.isFinite(ms);
            boolean usable=measured && count>=3;
            if ("lan".equals(IDS[i])) lanEcho=measured;
            else if (!"relay".equals(IDS[i])) publicEcho |= measured;
            if (!"relay".equals(IDS[i]) && !usable && progress!=null && !progress.isNull(IDS[i])) {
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
        String tcp=tcpObservation(data.optString("tcpReason",""));
        if (!tcp.isEmpty()) {
            if (details.length()>0) details.append('\n');
            details.append("手机 TCP 同时打开  ·  ").append(tcp);
            // The native report omits an elapsed value rounded down to zero.
            int ms=data.optInt("tcpMs");
            details.append("  ·  耗时 ").append(ms<=0 ? "<1" : String.valueOf(ms)).append(" ms");
        }
        stages.setText(details.toString());
        stages.setVisibility(details.length()>0 ? View.VISIBLE : View.GONE);
        String mobile=data.optString("phone",""), desktop=data.optString("mac","");
        String empty=done ? "无结果" : "等待结果";
        String mapping=data.optString("mappingCheck","");
        phone.setText("手机\n"+(mobile.isEmpty() ? empty : mobile)
            +(mapping.isEmpty() ? "" : "\nSTUN 复测   "+mappingObservation(mapping)));
        mac.setText("Mac\n"+(desktop.isEmpty() ? empty : desktop));
        int left=data.optInt("remaining",0);
        if (!done && current!=null) {
            String phase=left>0 ? "剩余约 "+left+" 秒" : routes==null ? "正在连接" : "正在汇总";
            badge.setText(current.source.label()+" IPv4   ·   "+phase);
        }
        JSONObject link=data.optJSONObject("link");
        int acks=link==null ? 0 : Math.max(0,link.optInt("acks"));
        int confirmed=-1;
        if (acks>0 && error.isEmpty()) {
            for (int i=0;i<IDS.length;i++) {
                if (IDS[i].equals(link.optString("path"))) confirmed=i;
            }
        }
        if (confirmed>=0) {
            if ("lan".equals(IDS[confirmed])) lanEcho=true;
            else if (!"relay".equals(IDS[confirmed])) publicEcho=true;
        }
        if (error.isEmpty()) {
            showDiagnosis(data,done,lanEcho,publicEcho);
        } else {
            diagnosis.setVisibility(View.GONE);
            gateway.setVisibility(View.GONE);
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
        private boolean registered, sawLan, sawPublic;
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
                        String raw=runCheck(source.network.getNetworkHandle(),source.ip,source.iface,
                            auth,source.prefix,source.transport());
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
            if (SystemClock.elapsedRealtime()-started>=FOREGROUND_LIMIT_MS) { abort("本轮已超时，请重试。"); return; }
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
            if (source.network.equals(n) && (!allowed(caps) || caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)!=source.wifi)) changed();
        }
        @Override public void onLinkPropertiesChanged(Network n,LinkProperties lp) {
            if (source.network.equals(n) && !source.matches(path(n,lp,cm.getNetworkCapabilities(n)))) changed();
        }
        private void changed() { abort("网络或 IPv4 已变化，请在网络稳定后重新测试。"); }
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
            show(new JSONObject(),false);
            headline.setText("已停止诊断"); status.setText(reason);
            ui.postDelayed(this,250);
        }
        private void complete(JSONObject result) {
            WORKER.set(false);
            if (current!=this) return;
            if (result!=null) saveCredential(result);
            if (!aborted && !source.matches(activePath())) changed();
            detach();
            if (!aborted) {
                if (result==null) {
                    show(new JSONObject(),false);
                    headline.setText("诊断已中断");
                    status.setText("请检查网络后重新测试。");
                } else show(result,true);
            }
            current=null;
            controls();
            badge.setText(source.label()+" IPv4   ·   "+(credential().isEmpty() ? "未配对" : "已配对"));
        }
    }

    @Override protected void onStop() {
        if (current!=null) current.abort("应用离开前台，本轮测试已取消。");
        super.onStop();
    }
}
