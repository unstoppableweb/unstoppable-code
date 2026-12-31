const artifactNoFilesScript = '''
(() => {
  const { apply, construct } = Reflect;
  const NativeFormData = FormData;
  const input = HTMLInputElement.prototype;
  const { isPrototypeOf } = Object.prototype;
  const { forEach, append, delete: remove } = NativeFormData.prototype;
  const click = HTMLElement.prototype.click;
  const showPicker = input.showPicker;
  const property = Object.getOwnPropertyDescriptor;
  const type = property(input, 'type').get;
  const value = property(input, 'value');
  const formData = property(FormDataEvent.prototype, 'formData').get;
  const picker = document.createElement('input');
  picker.type = 'file';
  const none = picker.files;

  const picksFiles = (node) =>
    apply(isPrototypeOf, input, [node]) && apply(type, node, []) === 'file';
  const copyText = (from, to) => {
    apply(forEach, from, [(value, name) => {
      if (typeof value === 'string') apply(append, to, [name, value]);
    }]);
    return to;
  };
  const dropFiles = (data) => {
    const all = construct(NativeFormData, []);
    let files = false;
    apply(forEach, data, [(value, name) => {
      if (typeof value !== 'string') files = true;
      apply(append, all, [name, value]);
    }]);
    if (!files) return data;
    apply(forEach, all, [(_, name) => { apply(remove, data, [name]); }]);
    return copyText(all, data);
  };
  const define = (target, name, descriptor) =>
    Object.defineProperty(target, name, { ...descriptor, configurable: false });

  window.addEventListener('click', (event) => {
    if (picksFiles(event.composedPath()[0])) event.preventDefault();
  }, true);
  define(HTMLElement.prototype, 'click', {
    value() { if (!picksFiles(this)) apply(click, this, []); },
  });
  if (showPicker) {
    define(input, 'showPicker', {
      value() {
        if (apply(type, this, []) !== 'file') apply(showPicker, this, []);
      },
    });
  }
  define(input, 'files', {
    get() { return picksFiles(this) ? none : null; },
    set() {},
  });
  define(input, 'value', {
    get() {
      return apply(type, this, []) === 'file' ? '' : apply(value.get, this, []);
    },
    set(next) { apply(value.set, this, [next]); },
  });
  define(input, 'webkitEntries', { get: () => [] });

  const TextFormData = new Proxy(NativeFormData, {
    construct: (target, args, created) =>
      copyText(construct(target, args), construct(target, [], created)),
  });
  define(window, 'FormData', { value: TextFormData });
  define(NativeFormData.prototype, 'constructor', { value: TextFormData });
  define(FormDataEvent.prototype, 'formData', {
    get() { return dropFiles(apply(formData, this, [])); },
  });

  define(DataTransfer.prototype, 'files', { get: () => none });
  define(DataTransferItem.prototype, 'getAsFile', { value: () => null });
  define(DataTransferItem.prototype, 'webkitGetAsEntry', { value: () => null });
})();
''';
