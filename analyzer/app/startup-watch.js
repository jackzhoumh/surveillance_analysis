// Runs independently when CSP blocks the main integrity checker itself.
document.addEventListener('securitypolicyviolation', (event) => {
  const error = document.getElementById('startup-error');
  if (error && event.effectiveDirective.startsWith('script-src') && event.blockedURI === 'inline') {
    document.getElementById('startup-status').textContent = '无法打开此工作台';
    error.textContent = '启动脚本未通过页面策略校验，请核对整文件 SHA-512';
  }
});
