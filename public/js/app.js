document.addEventListener("DOMContentLoaded", function () {
    const exploreBtn = document.getElementById("exploreBtn");
    const firstCard = document.querySelector(".feature-card");

    if (exploreBtn && firstCard) {
        exploreBtn.addEventListener("click", function () {
            firstCard.scrollIntoView({
                behavior: "smooth"
            });
        });
    }
});
