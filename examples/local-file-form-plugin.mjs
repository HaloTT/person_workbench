export function start() {}

export function createWebWorkspace() {
  return {
    title: "插件合成示例",
    pages: [{
      id: "file-form", title: "测试文件表单", multipartForm: true, liveRegions: true,
      render({ formAction, searchParams }) {
        const size = searchParams.get("bytes");
        const received = /^\d+$/u.test(size ?? "") ? `<p>收到 ${size} 字节。</p>` : "";
        const form = formAction ? `<form action="${formAction.path}" method="post" enctype="multipart/form-data">
          <input type="hidden" name="_workbench_form" value="${formAction.token}">
          <label>合成测试文件 <input type="file" name="sample" required></label>
          <button>提交</button></form>` : "";
        return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1"><h1>测试文件表单</h1>
          <p data-workbench-refresh-after="5000" data-workbench-live="clock">生成于 ${new Date().toISOString()}</p>
          ${received}${form}</html>`;
      },
      submit({ form }) {
        const file = form.get("sample");
        return new URLSearchParams(file instanceof File ? { bytes: file.size } : {});
      },
    }],
  };
}
