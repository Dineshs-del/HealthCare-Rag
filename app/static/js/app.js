
document.addEventListener("DOMContentLoaded", function () {

    const exploreBtn = document.getElementById("exploreBtn");

    exploreBtn.addEventListener("click", function () {
        document.querySelector(".feature-card").scrollIntoView({
            behavior: "smooth"
        });
    });

    console.log("Healthcare RAG Platform loaded successfully.");

});
