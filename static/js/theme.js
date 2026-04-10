(function () {
    const key = 'shift-planner-theme';

    function apply(theme) {
        document.documentElement.dataset.theme = theme;
        document.querySelectorAll('#themeToggle').forEach((toggle) => {
            toggle.checked = theme === 'dark';
        });
    }

    const saved = localStorage.getItem(key) || 'light';
    apply(saved);

    window.addEventListener('DOMContentLoaded', () => {
        apply(localStorage.getItem(key) || 'light');
        document.querySelectorAll('#themeToggle').forEach((toggle) => {
            toggle.addEventListener('change', () => {
                const next = toggle.checked ? 'dark' : 'light';
                localStorage.setItem(key, next);
                apply(next);
            });
        });
    });
})();
