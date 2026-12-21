
/* =====================================================
   DASHBOARD APPLICATION PRO
   GLOBAL SERVER SYNC SYSTEM
   ===================================================== */

(function () {
  'use strict';

  const API = '/api';

  async function request(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });

    if (response.status === 401) {
      window.location.href = '/login.html';
      throw new Error('Session expired. Please login again.');
    }

    const result = await response.json();

    if (!response.ok || result.ok === false) {
      throw new Error(result.error || 'Server request failed.');
    }

    return result;
  }

  // LOAD DATA FROM RAILWAY SERVER
  async function load(key) {
    const result = await request(
      `${API}/data/${encodeURIComponent(key)}`
    );

    return {
      data: result.data,
      updatedAt: result.updatedAt,
      updatedBy: result.updatedBy
    };
  }

  // SAVE DATA TO RAILWAY SERVER
  async function save(key, data) {
    return await request(
      `${API}/data/${encodeURIComponent(key)}`,
      {
        method: 'POST',
        body: JSON.stringify({ data })
      }
    );
  }

  // LIVE UPDATE FROM OTHER BROWSERS
  function subscribe(key, callback) {
    const stream = new EventSource(
      `${API}/stream`,
      { withCredentials: true }
    );

    stream.onmessage = function (event) {
      try {
        const message = JSON.parse(event.data);

        if (
          message.type === 'data-updated' &&
          message.key === key
        ) {
          callback(message);
        }
      } catch (error) {
        console.error('Sync message error:', error);
      }
    };

    stream.onerror = function (error) {
      console.warn('Dashboard sync connection interrupted.');
    };

    return function unsubscribe() {
      stream.close();
    };
  }

  // PUBLIC SYNC FUNCTIONS
  window.DashboardSync = {
    load,
    save,
    subscribe
  };

  console.log('Dashboard Server Sync initialized.');

})();
