import { describe, expect, it } from "vitest";
import { selectBrowserRow } from "./browserSelection";

const rows = ["蓝图", "日志", "测试", "说明"].map(name => ({name, directory:false, path:"/项目/"+name}));
const [a,b,c,d] = rows.map(n=>n.path);
const selection = {paths:[d], anchor:d};
describe("文件浏览多选", () => {
  it("按屏幕排序向上扩选，并用同一锚点收回", () => {
    const range = selectBrowserRow(selection,b,rows,true,false);
    expect(range).toEqual({paths:[b,c,d],anchor:d});
    expect(selectBrowserRow(range,c,rows,true,false).paths).toEqual([c,d]);
  });
  it("支持逐项增减和合并不连续选区", () => {
    const pair = selectBrowserRow(selection,a,rows,false,true);
    expect(selectBrowserRow(pair,b,rows,true,true).paths).toEqual([d,a,b]);
    expect(selectBrowserRow(pair,d,rows,false,true).paths).toEqual([a]);
  });
  it("锚点不在当前结果时从点击项重新选择", () => {
    expect(selectBrowserRow(selection,b,rows.slice(0,2),true,false)).toEqual({paths:[b],anchor:b});
  });
});
