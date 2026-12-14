const glyphs = {
  inbox: ['M4 4h16v13h-5l-3 3-3-3H4z', 'M8 8h8 M8 12h5'],
  box: ['M12 3 21 7.5v9L12 21l-9-4.5v-9z', 'm3 7.5 9 4.5 9-4.5 M12 12v9 M7.5 5.25l9 4.5'],
  settings: ['M4 6h16 M4 12h16 M4 18h16', 'M8 4v4 M16 10v4 M10 16v4'],
  refresh: ['M20 10a8 8 0 0 0-13.5-4.5L4 8 M4 4v4h4 M4 14a8 8 0 0 0 13.5 4.5L20 16 M20 20v-4h-4'],
  chevron: ['m9 6 6 6-6 6'],
  down: ['m6 9 6 6 6-6'],
  left: ['m14 6-6 6 6 6'],
  search: ['M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M14.5 14.5 20 20'],
  clock: ['M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2'],
  chat: ['M20 11a8 8 0 0 1-8 8c-1 0-2-.2-3-.6L4 20l1.6-4.6A8 8 0 1 1 20 11Z', 'M8 11h.01 M12 11h.01 M16 11h.01'],
  check: ['M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M8 12l2.5 2.5L16 9'],
  spark: ['M10 3c.7 4.8 2.2 6.3 7 7-4.8.7-6.3 2.2-7 7-.7-4.8-2.2-6.3-7-7 4.8-.7 6.3-2.2 7-7Z M18.5 14v6 M15.5 17h6'],
  user: ['M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21v-2a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v2'],
  truck: ['M3 5h12v12H3z M15 9h4l2 3v5h-6 M9 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M19 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0'],
  copy: ['M8 8h12v12H8z M16 4H4v12'],
  bolt: ['m13 2-8 12h6l-1 8 9-12h-6z'],
  send: ['m3 4 18 8-18 8 4-8-4-8Z M7 12h8'],
  external: ['M13 4h7v7 M20 4l-9 9 M10 5H4v15h15v-6'],
  close: ['m6 6 12 12 M18 6 6 18'],
  link: ['M9 15l6-6 M7 17l-1 1a3.5 3.5 0 0 1-5-5l5-5a3.5 3.5 0 0 1 5 0 M13 16a3.5 3.5 0 0 0 5 0l5-5a3.5 3.5 0 0 0-5-5l-1 1'],
  music: ['M10 17.5a2.5 2.5 0 1 1-2.5-2.5H10V4c1.5 3 3.5 4 6 4 M10 17.5V4'],
};

const images = new Map();
customElements.define('desk-icon', class extends HTMLElement {
  connectedCallback() {
    const name = this.getAttribute('name');
    this.setAttribute('aria-hidden', 'true');
    if (!glyphs[name]) return;
    if (!images.has(name)) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 72;
      const context = canvas.getContext('2d');
      context.scale(3, 3);
      context.strokeStyle = '#000';
      context.lineWidth = 1.7;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      glyphs[name].forEach(path => context.stroke(new Path2D(path)));
      images.set(name, canvas.toDataURL());
    }
    this.style.setProperty('--glyph', 'url(' + images.get(name) + ')');
  }
});
